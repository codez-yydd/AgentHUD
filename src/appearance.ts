/**
 * 外观偏好（主题 / 面板透明度）：
 * localStorage 持久化，通过 CSS 变量（.dark 类、--panel-alpha）即时生效。
 * 字号（--ui-scale）自 v1.8 起由 fontSettings.ts 统一管理；本文件的 UI_SCALE_KEY
 * 只保留旧键名供迁移读取，不再写入。
 */
import { emit } from "@tauri-apps/api/event";

/** 主题类型 */
export type Theme = "light" | "dark";

/** 外观变更广播事件（无 payload，接收方自行重读 localStorage 幂等对比）：
 *  主题（applyTheme）与语言（i18n setLocale）切换后通知 Session HUD 等
 *  同源独立窗口同步，命名对齐既有 zbar://agent-theme-progress */
export const APPEARANCE_CHANGED_EVENT = "zbar://appearance-changed";

/** 主题持久化键 */
export const THEME_KEY = "zbar-theme";
/** 主题来源偏好键（主窗口设置页三态）：light/dark/system。解析值照常写
 *  THEME_KEY（既有读取方零改动），本键只记「用户要哪种来源」——侧栏
 *  快捷切换（toggleTheme）写解析值时视为改选 light/dark 来源 */
export const THEME_PREF_KEY = "zbar-theme-pref";
/** 面板透明度持久化键 */
export const PANEL_ALPHA_KEY = "zbar-panel-alpha";
/** 面板透明度变更跨窗广播（无 payload，接收方重读 localStorage 后应用）：
 *  透明度设置入口迁到主窗口后，滑杆写盘时广播本事件，悬浮窗监听并
 *  applyPanelAlpha 实时跟随（--panel-alpha 只作用于面板窗样式，主窗口
 *  自身无需应用） */
export const PANEL_ALPHA_CHANGED_EVENT = "zbar://panel-alpha-changed";
/** 面板透明度默认值（与 index.css 中 --panel-alpha 初始值一致）。
 *  改版后面板默认不透明（设计稿是实底）；旧默认 0.55 由 loadPanelAlpha
 *  的一次性迁移翻成 1，用户自己调过的值不受影响 */
export const DEFAULT_PANEL_ALPHA = 1;
/** 改版前的默认透明度（迁移判定值）：已保存值恰好等于它且未打过迁移
 *  标记的视为「用户没调过」，随默认值一起翻成 1 */
export const LEGACY_PANEL_ALPHA = 0.55;
/** 面板透明度迁移标记键（v2 = 改版默认值从 0.55 → 1 的那次迁移）。
 *  打过标记后即使用户手动调回 0.55 也不再迁移 */
export const PANEL_ALPHA_MIGRATED_KEY = "zbar-panel-alpha-migrated-v2";
/** 旧版整体缩放（字体大小）持久化键：仅 fontSettings 迁移时读取 */
export const UI_SCALE_KEY = "zbar-ui-scale";

/** 读取主题偏好：仅 "dark" 视为暗色，其余（含无值/损坏值）一律亮色 */
export function loadTheme(): Theme {
  try {
    return localStorage.getItem(THEME_KEY) === "dark" ? "dark" : "light";
  } catch {
    return "light";
  }
}

/**
 * 应用主题：切换 <html> 的 .dark 类，并广播外观变更事件通知 Session HUD
 * 等同源独立窗口同步。启动首帧（main.tsx 仅暗色时）也会调用，此时 HUD
 * 窗口尚未创建、事件无人接收，多广播一次无害（HUD 侧重读 localStorage
 * 对比后幂等）；emit 失败静默，不影响本窗已生效的主题
 */
export function applyTheme(t: Theme): void {
  document.documentElement.classList.toggle("dark", t === "dark");
  emit(APPEARANCE_CHANGED_EVENT).catch(() => {
    /* 广播失败静默：主题在主面板本窗已生效 */
  });
}

/** 持久化主题偏好 */
export function persistTheme(t: Theme): void {
  try {
    localStorage.setItem(THEME_KEY, t);
  } catch {
    /* 忽略：QuotaExceededError、隐私模式等（对齐 cache.ts） */
  }
}

/** 切换主题并返回新值（供快捷按钮调用）。快捷切换是二态的显式选择：
 *  同时写来源偏好（zbar-theme-pref 为 light/dark）——「跟随系统」只能
 *  在主窗口设置页三态入口里选；这里不写 pref 的话，设置页的分段会停在
 *  system 而实际主题已被快捷切换固定，两端失步 */
export function toggleTheme(current: Theme): Theme {
  const next: Theme = current === "dark" ? "light" : "dark";
  applyTheme(next);
  persistTheme(next);
  persistThemePref(next);
  return next;
}

// ===== 主题来源三态（主窗口「设置」页入口；解析值仍写 THEME_KEY）=====

/** 主题来源：浅色 / 深色 / 跟随系统 */
export type ThemePref = "light" | "dark" | "system";

/** 读取主题来源偏好：仅 "system"/"dark"/"light" 是合法显式值；未设置或
 *  损坏时按**当前生效主题**回退（升级用户没有 pref 键，深色用户首次进
 *  设置页时分段应如实显示深色，而不是误显浅色） */
export function loadThemePref(): ThemePref {
  try {
    const v = localStorage.getItem(THEME_PREF_KEY);
    if (v === "system" || v === "dark" || v === "light") return v;
    return loadTheme();
  } catch {
    return loadTheme();
  }
}

/** 持久化主题来源偏好 */
export function persistThemePref(pref: ThemePref): void {
  try {
    localStorage.setItem(THEME_PREF_KEY, pref);
  } catch {
    /* 忽略：QuotaExceededError、隐私模式等（对齐 persistTheme） */
  }
}

/** 系统当前主题（prefers-color-scheme）：读取失败按浅色（与 loadTheme
 *  的兜底口径一致） */
export function systemTheme(): Theme {
  try {
    return window.matchMedia("(prefers-color-scheme: dark)").matches
      ? "dark"
      : "light";
  } catch {
    return "light";
  }
}

/** 解析来源偏好为生效主题 */
export function resolveThemePref(pref: ThemePref): Theme {
  return pref === "system" ? systemTheme() : pref;
}

/**
 * 应用主题来源（设置页入口）：写来源偏好 + 解析生效值写 THEME_KEY +
 * applyTheme（切 .dark 并广播 zbar://appearance-changed，面板 / HUD 等
 * 跟随窗零改动同步）。侧栏快捷切换（toggleTheme）不走这里——它写解析值
 * 即视为改选 light/dark 来源（快捷按钮是二态的，点它就是显式选择）。
 */
export function applyThemePref(pref: ThemePref): void {
  persistThemePref(pref);
  const resolved = resolveThemePref(pref);
  persistTheme(resolved);
  applyTheme(resolved);
}

/**
 * 启动主题引导（main.tsx / dashboard-main.tsx 首帧前调用）：
 * 来源为「跟随系统」时按**当前**系统主题重解析——应用未运行期间系统可能
 * 已切换深浅色，存储的解析值（THEME_KEY）是旧的；重解析后写回，保证
 * localStorage 里永远是新鲜值（Session HUD 等后启动窗口直接读它）。
 * 显式来源 / 未设置（按生效值回退）时与升级前 `loadTheme() === "dark"`
 * 的引导逐字节同语义。
 */
export function bootstrapTheme(): void {
  const resolved = resolveThemePref(loadThemePref());
  persistTheme(resolved);
  if (resolved === "dark") applyTheme("dark");
}

/**
 * 注册系统主题变化监听（幂等，进程内只挂一次）：来源偏好为「跟随系统」时，
 * 系统切深/浅色立即解析新值并 applyTheme（广播带动其他窗口跟随）；
 * 非 system 偏好下系统变化不产生任何动作。主窗口入口（dashboard-main）
 * 调用一次即可——主窗口存活期间面板经广播跟随（省内存改造后主窗口
 * 关闭即销毁，跟随只在其存活期内生效，重开窗口重新挂载本监听）。
 */
export function watchSystemTheme(): () => void {
  if (systemThemeWatched) return () => {};
  systemThemeWatched = true;
  try {
    const mq = window.matchMedia("(prefers-color-scheme: dark)");
    const onChange = () => {
      if (loadThemePref() !== "system") return;
      const resolved = systemTheme();
      persistTheme(resolved);
      applyTheme(resolved);
    };
    mq.addEventListener("change", onChange);
    return () => {
      mq.removeEventListener("change", onChange);
      systemThemeWatched = false;
    };
  } catch {
    return () => {};
  }
}

/** watchSystemTheme 已注册标记（应用生命周期内常驻，正常不解除） */
let systemThemeWatched = false;

/**
 * 读取面板透明度：非数字或超出 [0.2, 1] 回退默认值。
 * 一次性迁移：改版把默认值从 0.55 提到 1——已保存值恰好等于旧默认
 * （用户没自己调过）且未打过迁移标记时，写入新默认值并打标记后返回 1；
 * 其它已保存的值（用户自定的透明度）原样返回。读取 / 写入失败按现有
 * 风格静默回退默认值。
 */
export function loadPanelAlpha(): number {
  try {
    const v = parseFloat(localStorage.getItem(PANEL_ALPHA_KEY) ?? "");
    if (isNaN(v) || v < 0.2 || v > 1) return DEFAULT_PANEL_ALPHA;
    if (
      v === LEGACY_PANEL_ALPHA &&
      localStorage.getItem(PANEL_ALPHA_MIGRATED_KEY) !== "1"
    ) {
      localStorage.setItem(PANEL_ALPHA_MIGRATED_KEY, "1");
      persistPanelAlpha(DEFAULT_PANEL_ALPHA);
      return DEFAULT_PANEL_ALPHA;
    }
    return v;
  } catch {
    return DEFAULT_PANEL_ALPHA;
  }
}

/** 应用面板透明度：写 --panel-alpha CSS 变量（纯 DOM，不写盘） */
export function applyPanelAlpha(a: number): void {
  document.documentElement.style.setProperty("--panel-alpha", String(a));
}

/** 持久化面板透明度 */
export function persistPanelAlpha(a: number): void {
  try {
    localStorage.setItem(PANEL_ALPHA_KEY, String(a));
  } catch {
    /* 忽略：QuotaExceededError、隐私模式等（对齐 cache.ts） */
  }
}

// ===== 托盘右键菜单透明度（tray-menu 独立小窗，见 src-tauri/src/tray_menu.rs）=====

/** 托盘菜单底色透明度持久化键 */
export const TRAY_MENU_ALPHA_KEY = "zbar-tray-menu-alpha";
/** 托盘菜单透明度缺省值（亮色）：与 tray-menu.html 中 --m-bg-alpha 的亮色缺省一致 */
export const DEFAULT_TRAY_MENU_ALPHA = 0.76;
/** 托盘菜单透明度缺省值（暗色）：暗底略实一点，浅色壁纸上更稳 */
export const DEFAULT_TRAY_MENU_ALPHA_DARK = 0.82;
/** 托盘菜单透明度可调下限（40%）：再低文字在花壁纸上会糊 */
export const MIN_TRAY_MENU_ALPHA = 0.4;

/** 当前主题下的托盘菜单缺省透明度（口径同 loadTheme：仅 .dark 类算暗色） */
export function defaultTrayMenuAlpha(): number {
  return document.documentElement.classList.contains("dark")
    ? DEFAULT_TRAY_MENU_ALPHA_DARK
    : DEFAULT_TRAY_MENU_ALPHA;
}

/** 读取托盘菜单透明度：未设置或超出 [0.4, 1] 回退当前主题缺省值 */
export function loadTrayMenuAlpha(): number {
  try {
    const v = parseFloat(localStorage.getItem(TRAY_MENU_ALPHA_KEY) ?? "");
    if (!isNaN(v) && v >= MIN_TRAY_MENU_ALPHA && v <= 1) return v;
  } catch {
    /* localStorage 不可用：用缺省值 */
  }
  return defaultTrayMenuAlpha();
}

/** 应用托盘菜单透明度：写 #menu-root 的 --m-bg-alpha 内联变量（就地压住
 *  亮/暗两套缺省值；纯 DOM，不写盘）。变量必须落在 #menu-root 而不是
 *  <html>：两套缺省值就声明在 #menu-root 上，声明会盖住继承值 */
export function applyTrayMenuAlpha(a: number): void {
  document
    .getElementById("menu-root")
    ?.style.setProperty("--m-bg-alpha", String(a));
}

/** 持久化托盘菜单透明度 */
export function persistTrayMenuAlpha(a: number): void {
  try {
    localStorage.setItem(TRAY_MENU_ALPHA_KEY, String(a));
  } catch {
    /* 忽略：QuotaExceededError、隐私模式等（对齐 persistPanelAlpha） */
  }
}
