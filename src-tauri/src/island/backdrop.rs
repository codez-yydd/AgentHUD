//! 桌面底板采样。开启「不出现在截图和录屏里」时，DXGI 提供与面板位置对齐的
//! 桌面纹理。相邻区域只用于自动主题的亮度判断，采样避开窗口回采。
//! 采集过程不修改窗口采集标志，避免录制画面闪烁。

use std::sync::Arc;
#[cfg(windows)]
use std::sync::Mutex;
#[cfg(windows)]
use windows::Win32::Foundation::{HWND, RECT};

#[cfg(windows)]
#[path = "backdrop/desktop.rs"]
mod desktop;

#[cfg(windows)]
pub(super) fn reserve_native_capture() -> bool {
    desktop::reserve_for_native()
}

#[cfg(windows)]
pub(super) fn release_native_capture() {
    desktop::release_from_native();
}

/// 相邻区域按比例下采样，保留自动主题亮度判断所需的代表性；缩略图短边
/// 上限 256（曾为 320：每帧解码位图越大，前端光栅内存压力越大，256 在
/// 亮度统计上已远超充分采样密度）。
#[cfg(windows)]
const DOWNSCALE: u32 = 3;

#[derive(Clone, serde::Serialize)]
pub struct BackdropFrame {
    pub revision: u32,
    #[serde(skip)]
    jpeg: Option<Arc<Vec<u8>>>,
    pub aligned: bool,
    /// 相邻区域帧的平均亮度（0..=1，Rust 侧随帧算好；Aligned / Unavailable
    /// 路径为 `None`——全窗折射帧不参与自动主题，前端不需要亮度）。
    pub luminance: Option<f32>,
}

#[cfg(any(windows, test))]
#[derive(Clone, Copy, PartialEq, Eq)]
enum FrameSource {
    Aligned,
    Neighbor { width: u32, height: u32 },
    Unavailable,
}

#[cfg(any(windows, test))]
#[derive(Default)]
struct FrameCache {
    latest: Option<(FrameSource, BackdropFrame)>,
}

#[cfg(windows)]
static BACKDROP: Mutex<FrameCache> = Mutex::new(FrameCache { latest: None });

#[cfg(any(windows, test))]
impl FrameCache {
    fn reply(&self, known_revision: Option<u32>) -> Option<BackdropFrame> {
        self.latest
            .as_ref()
            .map(|(_, frame)| frame)
            .filter(|frame| Some(frame.revision) != known_revision)
            .cloned()
    }

    fn update(&mut self, source: FrameSource, jpeg: Option<Arc<Vec<u8>>>, luminance: Option<f32>) {
        let revision = self
            .latest
            .as_ref()
            .map_or(1, |(_, frame)| frame.revision.wrapping_add(1));
        self.latest = Some((
            source,
            BackdropFrame {
                revision,
                jpeg,
                aligned: source == FrameSource::Aligned,
                luminance,
            },
        ));
    }

    fn aligned(
        &mut self,
        jpeg: Arc<Vec<u8>>,
        known_revision: Option<u32>,
    ) -> Option<BackdropFrame> {
        let unchanged = self.latest.as_ref().is_some_and(|(source, frame)| {
            *source == FrameSource::Aligned && frame.jpeg.as_ref() == Some(&jpeg)
        });
        if !unchanged {
            self.update(FrameSource::Aligned, Some(jpeg), None);
        }
        self.reply(known_revision)
    }

    fn neighbor(
        &mut self,
        source: FrameSource,
        luminance: Option<f32>,
        known_revision: Option<u32>,
    ) -> Option<BackdropFrame> {
        // 邻域只影响自动明暗。亮度和尺寸相同时，前端可继续使用上次的值。
        if !self
            .latest
            .as_ref()
            .is_some_and(|(latest, frame)| *latest == source && frame.luminance == luminance)
        {
            self.update(source, None, luminance);
        }
        self.reply(known_revision)
    }

    fn unavailable(&mut self, known_revision: Option<u32>) -> Option<BackdropFrame> {
        if !matches!(self.latest.as_ref(), Some((FrameSource::Unavailable, _))) {
            self.update(FrameSource::Unavailable, None, None);
        }
        self.reply(known_revision)
    }

    fn during_capture(
        &mut self,
        excluded: bool,
        sample_neighbor: bool,
        known_revision: Option<u32>,
    ) -> Option<BackdropFrame> {
        match self.latest.as_ref().map(|(source, _)| *source) {
            Some(FrameSource::Aligned) if excluded => self.reply(known_revision),
            Some(FrameSource::Neighbor { .. }) if sample_neighbor => self.reply(known_revision),
            _ => self.unavailable(known_revision),
        }
    }
}

#[cfg(windows)]
fn backdrop_cache() -> Result<std::sync::MutexGuard<'static, FrameCache>, String> {
    BACKDROP
        .lock()
        .map_err(|_| "桌面底板缓存不可用".to_string())
}

/// 直接读取 GDI 的 BGRA。屏幕 DIB 的 alpha 是保留字节，不参与 Rec.709 计算。
#[cfg(any(windows, test))]
fn dib_luminance(bgra: &[u8]) -> f32 {
    let mut rgb = [0u32; 3];
    for px in bgra.chunks_exact(4) {
        rgb[0] += u32::from(px[2]);
        rgb[1] += u32::from(px[1]);
        rgb[2] += u32::from(px[0]);
    }
    (0.2126 * rgb[0] as f32 + 0.7152 * rgb[1] as f32 + 0.0722 * rgb[2] as f32)
        / (255.0 * (bgra.len() / 4).max(1) as f32)
}

/// 折射帧为小端 u32 版本号 + JPEG。无变化、邻域亮度和不可用仍走轻量 JSON。
#[cfg(any(windows, test))]
pub(super) fn response(frame: Option<BackdropFrame>) -> Result<tauri::ipc::Response, String> {
    if let Some(BackdropFrame {
        revision,
        jpeg: Some(bytes),
        ..
    }) = &frame
    {
        let mut packet = Vec::with_capacity(4 + bytes.len());
        packet.extend_from_slice(&revision.to_le_bytes());
        packet.extend_from_slice(bytes);
        return Ok(tauri::ipc::Response::new(packet));
    }
    serde_json::to_string(&frame)
        .map(tauri::ipc::Response::new)
        .map_err(|e| e.to_string())
}

#[cfg(test)]
mod cache_tests {
    use super::*;

    fn neighbor(width: u32, height: u32) -> FrameSource {
        FrameSource::Neighbor { width, height }
    }

    #[test]
    fn dib_luminance_uses_bgr_order_and_ignores_reserved_byte() {
        assert_eq!(dib_luminance(&[0, 0, 0, 255]), 0.0);
        assert!((dib_luminance(&[255, 255, 255, 0]) - 1.0).abs() < 1e-5);
        assert!((dib_luminance(&[0, 0, 255, 0]) - 0.2126).abs() < 1e-5);
        assert!((dib_luminance(&[0, 0, 255, 0, 255, 0, 0, 255]) - 0.1424).abs() < 1e-5);
    }

    #[test]
    fn ipc_only_sends_image_bytes_for_aligned_frames() {
        use tauri::ipc::{InvokeResponseBody, IpcResponse};
        let mut cache = FrameCache::default();
        let frame = cache.aligned(Arc::new(vec![255, 216, 255]), None);
        let InvokeResponseBody::Raw(packet) = response(frame).unwrap().body().unwrap() else {
            panic!()
        };
        assert_eq!(packet, vec![1, 0, 0, 0, 255, 216, 255]);
        let frame = cache.neighbor(neighbor(10, 16), Some(0.5), None);
        let InvokeResponseBody::Json(json) = response(frame).unwrap().body().unwrap() else {
            panic!()
        };
        assert_eq!(
            serde_json::from_str::<serde_json::Value>(&json).unwrap(),
            serde_json::json!({"revision":2, "aligned":false, "luminance":0.5})
        );
        let InvokeResponseBody::Json(json) = response(None).unwrap().body().unwrap() else {
            panic!()
        };
        assert_eq!(json, "null");
    }

    #[test]
    fn resends_unacknowledged_neighbor_without_pixels() {
        let mut cache = FrameCache::default();
        let source = neighbor(10, 16);
        let first = cache.neighbor(source, Some(0.5), None).unwrap();
        let missed = cache.neighbor(source, Some(0.5), None).unwrap();
        assert_eq!(first.revision, missed.revision);
        assert!(!missed.aligned && missed.jpeg.is_none());
        assert_eq!(missed.luminance, Some(0.5));
        assert!(cache
            .neighbor(source, Some(0.5), Some(first.revision))
            .is_none());
        let changed = cache
            .neighbor(source, Some(0.6), Some(first.revision))
            .unwrap();
        assert_ne!(first.revision, changed.revision);
        assert!(cache
            .neighbor(neighbor(16, 10), Some(0.6), Some(changed.revision))
            .is_some());
    }

    #[test]
    fn returning_to_same_neighbor_pixels_after_aligned_frame_publishes_them() {
        let mut cache = FrameCache::default();
        let source = neighbor(10, 16);
        let initial = cache.neighbor(source, None, None).unwrap();
        let aligned = cache
            .aligned(Arc::new(vec![1]), Some(initial.revision))
            .unwrap();
        assert!(aligned.aligned);
        assert!(cache
            .aligned(Arc::new(vec![1]), Some(aligned.revision))
            .is_none());
        let neighbor_again = cache
            .neighbor(source, None, Some(aligned.revision))
            .unwrap();
        assert_ne!(aligned.revision, neighbor_again.revision);
        assert!(!neighbor_again.aligned);
        assert!(neighbor_again.jpeg.is_none());
    }

    #[test]
    fn unavailable_clears_aligned_frame_and_is_resendable_until_acknowledged() {
        let mut cache = FrameCache::default();
        let aligned = cache.aligned(Arc::new(vec![1]), None).unwrap();
        let missing = cache.unavailable(Some(aligned.revision)).unwrap();
        assert_ne!(missing.revision, aligned.revision);
        assert!(!missing.aligned);
        assert!(missing.jpeg.is_none());
        assert_eq!(cache.unavailable(None).unwrap().revision, missing.revision);
        assert!(cache.unavailable(Some(missing.revision)).is_none());

        let recovered = cache
            .aligned(Arc::new(vec![1]), Some(missing.revision))
            .unwrap();
        assert_ne!(recovered.revision, missing.revision);
        assert!(recovered.aligned);
    }

    #[test]
    fn paused_capture_only_reuses_frames_allowed_in_the_current_mode() {
        let mut cache = FrameCache::default();
        let aligned = cache.aligned(Arc::new(vec![1]), None).unwrap();
        assert_eq!(
            cache.during_capture(true, false, None).unwrap().revision,
            aligned.revision
        );
        let missing = cache
            .during_capture(false, true, Some(aligned.revision))
            .unwrap();
        assert!(missing.jpeg.is_none());
        let neighbor = cache
            .neighbor(neighbor(10, 16), None, Some(missing.revision))
            .unwrap();
        assert_eq!(
            cache.during_capture(false, true, None).unwrap().revision,
            neighbor.revision
        );
        assert!(cache
            .during_capture(false, false, Some(neighbor.revision))
            .unwrap()
            .jpeg
            .is_none());
    }
}

/// 窗口所在显示器的物理边界和句柄。
#[cfg(target_os = "windows")]
fn monitor_for(hwnd: HWND) -> Option<desktop::Monitor> {
    use windows::Win32::Graphics::Gdi::{
        GetMonitorInfoW, MonitorFromWindow, MONITORINFO, MONITOR_DEFAULTTONEAREST,
    };
    let mut info = MONITORINFO {
        cbSize: std::mem::size_of::<MONITORINFO>() as u32,
        ..MONITORINFO::default()
    };
    let monitor = unsafe { MonitorFromWindow(hwnd, MONITOR_DEFAULTTONEAREST) };
    if !unsafe { GetMonitorInfoW(monitor, &mut info) }.as_bool() {
        return None;
    }
    Some(desktop::Monitor {
        id: monitor.0 as usize,
        bounds: info.rcMonitor,
    })
}

#[cfg(windows)]
fn window_rect(hwnd: HWND) -> Option<RECT> {
    use windows::Win32::UI::WindowsAndMessaging::GetWindowRect;

    let mut rect = RECT::default();
    unsafe { GetWindowRect(hwnd, &mut rect) }.ok()?;
    (rect.right > rect.left && rect.bottom > rect.top).then_some(rect)
}

#[cfg(windows)]
fn bounding_rect(a: RECT, b: RECT) -> RECT {
    RECT {
        left: a.left.min(b.left),
        top: a.top.min(b.top),
        right: a.right.max(b.right),
        bottom: a.bottom.max(b.bottom),
    }
}

#[cfg(windows)]
fn sample_outside_motion(sample: RECT, before: RECT, after: RECT) -> bool {
    let window = bounding_rect(before, after);
    sample.right <= window.left
        || window.right <= sample.left
        || sample.bottom <= window.top
        || window.bottom <= sample.top
}

/// 背景合成也可能晚于窗口移动，邻域取样避开请求时和当前的窗口位置。
#[cfg(windows)]
fn neighbor_outside_window(
    (x, y, w, h): (i32, i32, u32, u32),
    current: RECT,
    monitor: RECT,
) -> Option<(i32, i32, u32, u32)> {
    let requested = RECT {
        left: x,
        top: y,
        right: x.checked_add(i32::try_from(w).ok()?)?,
        bottom: y.checked_add(i32::try_from(h).ok()?)?,
    };
    let window = bounding_rect(requested, current);
    sample_rect(
        (
            window.left,
            window.top,
            u32::try_from(window.right.checked_sub(window.left)?).ok()?,
            u32::try_from(window.bottom.checked_sub(window.top)?).ok()?,
        ),
        (
            monitor.left,
            monitor.top,
            monitor.right - monitor.left,
            monitor.bottom - monitor.top,
        ),
    )
}

/// 在显示器内取灵动岛附近的桌面区域，避免截入岛窗口和屏幕外的黑色像素。
/// 优先取同一水平带的右侧 / 左侧，再试下方 / 上方。
#[cfg(target_os = "windows")]
fn sample_rect(
    (wx, wy, ww, wh): (i32, i32, u32, u32),
    (ax, ay, aw, ah): (i32, i32, i32, i32),
) -> Option<(i32, i32, u32, u32)> {
    if aw <= 0 || ah <= 0 || ww == 0 || wh == 0 {
        return None;
    }
    let w = i32::try_from(ww).ok()?;
    let h = i32::try_from(wh).ok()?;
    let window_right = wx.saturating_add(w);
    let window_bottom = wy.saturating_add(h);
    let area_right = ax.saturating_add(aw);
    let area_bottom = ay.saturating_add(ah);

    // 画布比可见本体大，停靠时它自然伸出屏幕。侧带使用可见区间。
    let visible_x = wx.max(ax);
    let visible_y = wy.max(ay);
    let visible_w = window_right.min(area_right).saturating_sub(visible_x);
    let visible_h = window_bottom.min(area_bottom).saturating_sub(visible_y);

    // 至少留 64px 才值得拉伸；再窄就会把一列像素拉成竖条纹。
    const MIN_SIDE: i32 = 64;
    if visible_h > 0 {
        let right_x = window_right.max(ax);
        let left_x = wx.min(area_right);
        let right_w = area_right.saturating_sub(right_x).min(w);
        let left_w = left_x.saturating_sub(ax).min(w);
        if right_w >= MIN_SIDE.min(w) {
            return Some((right_x, visible_y, right_w as u32, visible_h as u32));
        }
        if left_w >= MIN_SIDE.min(w) {
            return Some((left_x - left_w, visible_y, left_w as u32, visible_h as u32));
        }
    }
    if visible_w > 0 {
        let below_y = window_bottom.max(ay);
        let above_y = wy.min(area_bottom);
        let below_h = area_bottom.saturating_sub(below_y).min(h);
        let above_h = above_y.saturating_sub(ay).min(h);
        if below_h >= MIN_SIDE.min(h) {
            return Some((visible_x, below_y, visible_w as u32, below_h as u32));
        }
        if above_h >= MIN_SIDE.min(h) {
            return Some((
                visible_x,
                above_y - above_h,
                visible_w as u32,
                above_h as u32,
            ));
        }
    }
    None
}

#[cfg(all(test, target_os = "windows"))]
mod tests {
    use super::{neighbor_outside_window, sample_outside_motion, sample_rect, RECT};

    #[test]
    fn centered_island_samples_the_right_band() {
        // 液态画布窗口 780×632：右侧只剩 456px，取右侧带（同尺寸拉伸）
        assert_eq!(
            sample_rect((684, 0, 780, 632), (0, 0, 1920, 1080)),
            Some((1464, 0, 456, 632))
        );
    }

    #[test]
    fn right_docked_island_samples_the_left_band() {
        assert_eq!(
            sample_rect((1368, 0, 780, 632), (0, 0, 1920, 1080)),
            Some((588, 0, 780, 632))
        );
    }

    #[test]
    fn narrow_screen_shrinks_the_sample_instead_of_overlapping() {
        let (sx, sy, sw, sh) = sample_rect((407, 0, 780, 632), (0, 0, 1366, 768)).unwrap();
        assert_eq!((sx, sy, sw, sh), (1187, 0, 179, 632));
        assert!(sx >= 407 + 780, "采样不能压在窗口上");
    }

    #[test]
    fn top_and_bottom_docked_bands_exclude_offscreen_rows() {
        assert_eq!(
            sample_rect((570, -70, 780, 632), (0, 0, 1920, 1080)),
            Some((1350, 0, 570, 562))
        );
        assert_eq!(
            sample_rect((570, 518, 780, 632), (0, 0, 1920, 1080)),
            Some((1350, 518, 570, 562))
        );
    }

    #[test]
    fn vertical_fallback_excludes_columns_in_other_monitors() {
        assert_eq!(
            sample_rect((-970, -100, 930, 600), (-900, -200, 900, 1000)),
            Some((-900, 500, 860, 300))
        );
    }

    #[test]
    fn no_usable_neighbor_skips_sampling_instead_of_capturing_the_island() {
        assert_eq!(sample_rect((0, 0, 780, 632), (0, 0, 800, 600)), None);
        assert_eq!(sample_rect((0, 0, 780, 632), (0, 0, 780, 632)), None);
    }

    #[test]
    fn moving_window_samples_outside_its_old_and_current_bounds() {
        let monitor = rect(0, 0, 1920, 1080);
        let current = rect(630, 20, 1410, 652);
        assert_eq!(
            neighbor_outside_window((570, 20, 780, 632), current, monitor),
            Some((1410, 20, 510, 632)),
        );
        assert_eq!(
            neighbor_outside_window((690, 20, 780, 632), current, monitor),
            Some((1470, 20, 450, 632)),
        );
    }

    #[test]
    fn moving_window_rejects_overlap_without_rejecting_parallel_motion() {
        let sample = rect(900, 50, 1200, 600);
        let before = rect(100, 50, 880, 682);
        assert!(sample_outside_motion(
            sample,
            before,
            rect(100, 95, 880, 727)
        ));
        assert!(sample_outside_motion(
            sample,
            before,
            rect(80, 95, 860, 727)
        ));
        assert!(!sample_outside_motion(
            sample,
            before,
            rect(130, 50, 910, 682)
        ));
        assert!(!sample_outside_motion(
            sample,
            before,
            rect(1210, 50, 1990, 682)
        ));
    }

    fn rect(left: i32, top: i32, right: i32, bottom: i32) -> RECT {
        RECT {
            left,
            top,
            right,
            bottom,
        }
    }
}

/// 抓取液态玻璃底板。只有来方已经确认显示最新版本时才省略图片。
///
/// `hwnd` 用 `isize` 传递，避免原始 HWND 指针跨线程的 `Send` 限制。
#[cfg(target_os = "windows")]
pub fn capture(
    hwnd: isize,
    x: i32,
    y: i32,
    width: u32,
    height: u32,
    known_revision: Option<u32>,
    sample_neighbor: bool,
) -> Result<Option<BackdropFrame>, String> {
    use std::ffi::c_void;
    use std::mem::size_of;
    use windows::Win32::Graphics::Gdi::{
        CreateCompatibleDC, CreateDIBSection, DeleteDC, DeleteObject, GdiFlush, GetDC, ReleaseDC,
        SelectObject, SetBrushOrgEx, SetStretchBltMode, StretchBlt, BITMAPINFO, BITMAPINFOHEADER,
        DIB_RGB_COLORS, HALFTONE, HGDIOBJ, SRCCOPY,
    };
    use windows::Win32::UI::WindowsAndMessaging::{
        GetWindowDisplayAffinity, WDA_EXCLUDEFROMCAPTURE,
    };

    let hwnd = HWND(hwnd as *mut c_void);
    let excluded = || {
        let mut affinity = 0;
        unsafe { GetWindowDisplayAffinity(hwnd, &mut affinity) }.is_ok()
            && affinity == WDA_EXCLUDEFROMCAPTURE.0
    };
    let paused = || {
        let excluded = excluded();
        backdrop_cache()
            .map(|mut cache| cache.during_capture(excluded, sample_neighbor, known_revision))
    };
    let unavailable = || {
        if crate::island::capture_guard::active() {
            return paused();
        }
        backdrop_cache().map(|mut cache| cache.unavailable(known_revision))
    };

    // 本应用截图或录屏期间只复用与当前采样模式匹配的帧。
    if crate::island::capture_guard::active() {
        return paused();
    }
    if width < 4 || height < 4 {
        return unavailable();
    }

    if excluded() {
        let aligned = (|| {
            let monitor = monitor_for(hwnd)?;
            let canvas = RECT {
                left: x,
                top: y,
                right: x.checked_add(i32::try_from(width).ok()?)?,
                bottom: y.checked_add(i32::try_from(height).ok()?)?,
            };
            desktop::capture(monitor, canvas)
        })();
        if crate::island::capture_guard::active() {
            return paused();
        }
        if let Some(jpeg) = aligned.filter(|_| excluded()) {
            return backdrop_cache().map(|mut cache| cache.aligned(jpeg, known_revision));
        }
    }
    if !excluded() {
        desktop::reset();
    }
    if !sample_neighbor {
        return unavailable();
    }
    let Some(window) = window_rect(hwnd) else {
        return unavailable();
    };
    let Some((sx, sy, sw, sh)) = monitor_for(hwnd)
        .and_then(|monitor| neighbor_outside_window((x, y, width, height), window, monitor.bounds))
    else {
        return unavailable();
    };
    let tw = (sw / DOWNSCALE).clamp(2, 256) as i32;
    let th = (sh / DOWNSCALE).clamp(2, 256) as i32;
    let sample = RECT {
        left: sx,
        top: sy,
        right: sx.saturating_add(sw as i32),
        bottom: sy.saturating_add(sh as i32),
    };
    let capture_bounds = || {
        if crate::island::capture_guard::active() {
            return None;
        }
        window_rect(hwnd)
    };
    let result = (|| -> Result<Option<f32>, String> {
        unsafe {
            let screen = GetDC(None);
            if screen.is_invalid() {
                return Err("取屏幕 DC 失败".into());
            }
            let mem = CreateCompatibleDC(Some(screen));
            if mem.is_invalid() {
                ReleaseDC(None, screen);
                return Err("创建内存 DC 失败".into());
            }

            let mut bmi = BITMAPINFO::default();
            bmi.bmiHeader = BITMAPINFOHEADER {
                biSize: size_of::<BITMAPINFOHEADER>() as u32,
                biWidth: tw,
                // 负高度 = 自上而下；屏幕抓取出来的行序和 CSS 背景一致。
                biHeight: -th,
                biPlanes: 1,
                biBitCount: 32,
                biCompression: 0, // BI_RGB
                ..Default::default()
            };

            let mut bits: *mut c_void = std::ptr::null_mut();
            let bitmap = match CreateDIBSection(Some(mem), &bmi, DIB_RGB_COLORS, &mut bits, None, 0)
            {
                Ok(b) => b,
                Err(e) => {
                    let _ = DeleteDC(mem);
                    ReleaseDC(None, screen);
                    return Err(format!("创建 DIB 失败: {e}"));
                }
            };

            let old = SelectObject(mem, HGDIOBJ(bitmap.0));
            let _ = SetStretchBltMode(mem, HALFTONE);
            let _ = SetBrushOrgEx(mem, 0, 0, None);
            let verified = capture_bounds()
                .filter(|before| sample_outside_motion(sample, window, *before))
                .and_then(|before| {
                    let copied = StretchBlt(
                        mem,
                        0,
                        0,
                        tw,
                        th,
                        Some(screen),
                        sx,
                        sy,
                        sw as i32,
                        sh as i32,
                        SRCCOPY,
                    );
                    // 等待本轮 GDI 写入，再检查实际窗口并读取位图内存。
                    let flushed = GdiFlush();
                    let after = capture_bounds()?;
                    sample_outside_motion(sample, before, after)
                        .then_some(copied.as_bool() && flushed.as_bool())
                });

            let luminance = if verified == Some(true) && !bits.is_null() {
                let len = (tw * th * 4) as usize;
                let raw = std::slice::from_raw_parts(bits as *const u8, len);
                Some(dib_luminance(raw))
            } else {
                None
            };

            SelectObject(mem, old);
            let _ = DeleteObject(HGDIOBJ(bitmap.0));
            let _ = DeleteDC(mem);
            ReleaseDC(None, screen);

            if verified.is_none() {
                return Ok(None);
            }
            luminance
                .map(Some)
                .ok_or_else(|| "StretchBlt 抓取桌面失败".to_string())
        }
    })();

    if crate::island::capture_guard::active() {
        return paused();
    }
    let Ok(Some(luminance)) = result else {
        return unavailable();
    };
    let source = FrameSource::Neighbor {
        width: tw as u32,
        height: th as u32,
    };
    Ok(backdrop_cache()?.neighbor(source, Some(luminance), known_revision))
}

#[cfg(not(target_os = "windows"))]
pub fn capture(
    _hwnd: isize,
    _x: i32,
    _y: i32,
    _width: u32,
    _height: u32,
    _known_revision: Option<u32>,
    _sample_neighbor: bool,
) -> Result<Option<BackdropFrame>, String> {
    Err("桌面毛玻璃采样仅支持 Windows".into())
}
