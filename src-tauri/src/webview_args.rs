//! WebView2 建窗参数统一辅助（内存压降专项）。
//!
//! ⚠️ v2.0.2 事故回滚记录（2026-11-15）：本模块曾给所有窗口统一追加
//! `--process-per-site`（同源窗口共享 1 个渲染进程，常驻内存收益明显）。
//! 发布后用户实测：打开主窗口（dashboard 重页面冷建进共享渲染进程）
//! 直接白屏且整个应用无响应、须任务管理器强杀——v2.0.1（独立渲染进程
//! + 预建窗口）无此问题，托盘菜单等轻窗口冷建也正常，指向共享渲染
//! 进程下重页面初始化死锁并拖死等待中的主线程。v2.0.3 起移除该开关，
//! 恢复 WebView2 默认的每窗口独立渲染进程。窗口按需建/用完销毁的改造
//! 保留（关闭即释放渲染进程），常驻进程数不受影响。
//!
//! ⚠️ additionalBrowserArgs 是整体替换语义（wry 0.55.1 webview2/mod.rs
//! 中 `unwrap_or_else` 只在未设置时才拼默认串）：一旦设置，wry 自带的
//! `--disable-features=msWebOOUI,msPdfOOUI,msSmartScreenProtection`
//! （关闭 mini menu / PDF OOUI / SmartScreen）与 autoplay / proxy 追加
//! 都不会再拼接。Wry 默认启用 autoplay，会在未配置参数的窗口里额外添加
//! `--autoplay-policy=no-user-gesture-required`。共用数据目录的 Windows 窗口
//! 应统一使用本辅助函数，避免 WebView2 因浏览器参数不一致而拒绝创建环境。
//!
//! 保留本模块与 merged_renderer() 调用点的意义：WebView2 浏览器参数
//! 的唯一注入点，未来需要增删开关只改这里，不会各建窗点漂移。

use tauri::{Manager, Runtime, WebviewWindowBuilder};

/// wry 0.55.1 WebView2 默认浏览器参数（原样保留，见模块注释）。
/// 默认串来源：wry-0.55.1/src/webview2/mod.rs `default_args`。
pub(crate) const WEBVIEW2_BROWSER_ARGS: &str =
    "--disable-features=msWebOOUI,msPdfOOUI,msSmartScreenProtection";

/// 为 `WebviewWindowBuilder` 统一追加 WebView2 合并渲染进程参数的扩展
/// trait：所有建窗点在链式调用中插一个 `.merged_renderer()` 即可，保证
/// 参数串只有这一处定义、不会各点漂移。
pub(crate) trait MergedRendererBuilder<R: Runtime> {
    fn merged_renderer(self) -> Self;
}

impl<'a, R: Runtime, M: Manager<R>> MergedRendererBuilder<R> for WebviewWindowBuilder<'a, R, M> {
    fn merged_renderer(self) -> Self {
        self.additional_browser_args(WEBVIEW2_BROWSER_ARGS)
    }
}

/// 隐藏待命的窗口允许 WebView2 回收缓存，显示或导航到工作页前恢复。
/// 不挂起脚本，通知监听、热键和预热窗口都继续工作。旧版运行时不支持就跳过。
pub(crate) fn set_idle(window: &tauri::WebviewWindow, idle: bool) {
    #[cfg(windows)]
    {
        use webview2_com::Microsoft::Web::WebView2::Win32::{
            ICoreWebView2_19, COREWEBVIEW2_MEMORY_USAGE_TARGET_LEVEL_LOW,
            COREWEBVIEW2_MEMORY_USAGE_TARGET_LEVEL_NORMAL,
        };
        use windows::core::Interface;

        // COM 对象只在 WebView 所在的 UI 线程访问，不跨线程保存。
        let _ = window.with_webview(move |webview| unsafe {
            let Ok(core) = webview.controller().CoreWebView2() else {
                return;
            };
            let Ok(view) = core.cast::<ICoreWebView2_19>() else {
                return;
            };
            let _ = view.SetMemoryUsageTargetLevel(if idle {
                COREWEBVIEW2_MEMORY_USAGE_TARGET_LEVEL_LOW
            } else {
                COREWEBVIEW2_MEMORY_USAGE_TARGET_LEVEL_NORMAL
            });
        });
    }
    #[cfg(not(windows))]
    let _ = (window, idle);
}

/// A hidden HWND can leave WebView2 reporting document.hidden=false. Mirror the
/// actual top-level window on the UI thread, including queued show/hide pairs.
/// Never infer visibility from focus (a pinned panel may be unfocused).
#[cfg(windows)]
pub(crate) fn sync_visibility(window: &tauri::WebviewWindow) {
    use windows::Win32::UI::WindowsAndMessaging::{IsIconic, IsWindowVisible};
    let Ok(hwnd) = window.hwnd() else { return };
    let raw = hwnd.0 as isize;
    let _ = window.with_webview(move |view| unsafe {
        let hwnd = windows::Win32::Foundation::HWND(raw as _);
        let visible = IsWindowVisible(hwnd).as_bool() && !IsIconic(hwnd).as_bool();
        let controller = view.controller();
        let mut current = windows::core::BOOL::default();
        if controller.IsVisible(&mut current).is_err() || current.as_bool() != visible {
            let _ = controller.SetIsVisible(visible);
        }
    });
}

/// Only the dashboard and panel opt in. The native minimize/restore path
/// delivers WM_SIZE even when there is no matching focus transition.
#[cfg(windows)]
pub(crate) fn track_visibility(window: &tauri::WebviewWindow) {
    sync_visibility(window);
    let app = window.app_handle().clone();
    let label = window.label().to_owned();
    window.on_window_event(move |event| {
        if matches!(event, tauri::WindowEvent::Resized(_)) {
            if let Some(win) = app.get_webview_window(&label) {
                sync_visibility(&win);
            }
        }
    });
}

/// Run alone on a Windows desktop with WebView2 installed. The blank page
/// reports its own visibility, independently of the native window flags.
#[cfg(all(test, windows))]
#[test]
#[ignore = "requires Windows desktop and a dedicated Tauri event loop"]
fn native_window_visibility() {
    use std::{sync::mpsc, time::Duration};
    let profile = tempfile::tempdir().unwrap();
    let path = profile.path().to_owned();
    let (result, done) = mpsc::channel();
    let app = tauri::Builder::default()
        .any_thread()
        .setup(move |app| {
            let (title, titles) = mpsc::channel();
            let win = WebviewWindowBuilder::new(
                app,
                "visibility-test",
                tauri::WebviewUrl::External("about:blank".parse()?),
            )
            .data_directory(path)
            .visible(false)
            .focused(false)
            .focusable(false)
            .skip_taskbar(true)
            .position(-14000.0, -14000.0)
            .on_document_title_changed(move |_, value| {
                let _ = title.send(value);
            })
            .build()?;
            track_visibility(&win);
            let handle = app.handle().clone();
            std::thread::spawn(move || {
                let check = || -> Result<(), String> {
                    let expect = |step: &str, hidden: bool| {
                        for i in 0..50 {
                            let tag = format!("{step}-{i}:");
                            win.eval(format!("document.title = '{tag}' + document.hidden"))
                                .map_err(|e| e.to_string())?;
                            if titles.recv_timeout(Duration::from_millis(100)).ok()
                                == Some(format!("{tag}{hidden}"))
                            {
                                return Ok(());
                            }
                            std::thread::sleep(Duration::from_millis(30));
                        }
                        Err(format!("{step}: expected document.hidden={hidden}"))
                    };
                    expect("prewarm", true)?;
                    crate::panel::show(&win);
                    expect("show", false)?;
                    win.minimize().map_err(|e| e.to_string())?;
                    expect("minimize", true)?;
                    win.unminimize().map_err(|e| e.to_string())?;
                    expect("restore", false)?;
                    crate::panel::hide(&win);
                    expect("hide", true)?;
                    crate::panel::show(&win);
                    expect("reopen", false)
                };
                let _ = result.send(check());
                handle.exit(0);
            });
            Ok(())
        })
        .build(tauri::generate_context!())
        .unwrap();
    app.run_return(|_, _| {});
    done.recv().unwrap().unwrap();
}
