/**
 * 桌面速度悬浮窗入口（speed-hud.html）。独立于 panel/dashboard 入口，单独打包。
 */
import { createRoot } from "react-dom/client";
import { SpeedHudApp } from "./speed/SpeedHudApp";
import { IS_TAURI } from "./speed/preview";
import "./speed/speed-hud.css";

// 浏览器预览铺一张桌面感渐变壁纸检验玻璃卡片；Tauri 透明窗口保持 body 透明。
if (!IS_TAURI) document.documentElement.classList.add(new URLSearchParams(location.search).get("mode") === "character" ? "stage-preview" : "is-preview");

// 设计稿 660×600 整体等比缩放到当前窗口（Rust 侧按 zoom 与屏幕大小计算建窗尺寸；
// 预览时随浏览器窗口缩放，方便看大图 / 小屏效果）。
function fitHud(): void {
  const vw = window.innerWidth || 660;
  const vh = window.innerHeight || 600;
  const fit = Math.min(vw / 660, vh / 600);
  document.documentElement.style.setProperty("--hud-fit", fit.toFixed(4));
}
fitHud();
window.addEventListener("resize", fitHud);

// 禁用 WebView2 默认右键菜单（透明悬浮窗不弹出“刷新/打印”等原生菜单）。
document.addEventListener(
  "contextmenu",
  (event) => {
    const target = event.target as HTMLElement | null;
    if (target?.closest("input, textarea, [contenteditable='true']")) return;
    event.preventDefault();
  },
  true
);

const root = document.getElementById("root");
if (root) {
  createRoot(root).render(<SpeedHudApp />);
}
