import { checkDeviceUsage, evidenceCount, evidenceText, splitUsage, type UsageCount } from "./usageEvidence";
/**
 * 托盘右键菜单壳（macOS / Windows）。
 *
 * 零 React 轻壳（照 session-hud-main.ts 的架构哲学）：菜单是静态少量
 * 单项 + 一块用量面板，无需 React 运行时。职责：
 * - 状态流：启动与每次窗口重新显示时（window focus 事件——Rust 侧
 *   show_tray_menu 在 show 后必调 set_focus，focus 事件必达）invoke
 *   tray_menu_state（轻量文件读）拉版本 / HUD 开关 / 币种；用量页的
 *   汇总与趋势走 tray_menu_usage，按用户选择的时间和设备查询。
 * - 动作流：快捷入口与底栏 invoke tray_menu_action（open-main /
 *   open-panel / hud-toggle / quit），后端执行后统一 hide 菜单窗口；
 *   开机自启直接走官方 autostart 插件（本地 LaunchAgent/注册表，无需
 *   自定义命令）；Esc 走 tray_menu_action("close") 统一收起（hide +
 *   挂空闲销毁调度），命令失败再兜底 getCurrentWindow().hide()。
 * - 用量页：档位（当天 / 7 天 / 30 天 / 全部）每次显示默认回到「当天」
 *   （不落 localStorage，打开期间可自由切换）；指标（Tokens / 请求 /
 *   成本）仍记忆在 localStorage。趋势图为纯 DOM/CSS 柱状图（不引入图表
 *   库），空桶补齐、超过 31 根自动合并相邻桶；悬停显示 tooltip。
 * - 语言/主题同步：轻量双语词典（zh/en），语言偏好读主面板写入的
 *   localStorage 键（同源 WebView 共享；缺失/异常回退 zh），不引入
 *   i18n 运行时；主题读 zbar-theme 切 <html>.dark（仅 "dark" 视为暗色，
 *   对齐 appearance.ts loadTheme 语义）。两者启动各读一次，随后监听
 *   zbar://appearance-changed（APPEARANCE_CHANGED_EVENT，主面板
 *   setLocale/applyTheme 发出，无 payload）即时跟随：语言变化全量重
 *   渲染文案，主题变化纯 CSS 生效无需重渲染。
 * - 菜单透明度：快捷页「透明度」滑块调节窗口底色不透明度（40%~100%，
 *   只调 --m-bg-alpha 玻璃底、文字不受影响），拖动即时生效、松手写
 *   localStorage（zbar-tray-menu-alpha，读写在 appearance.ts），亮/暗
 *   两套缺省值分别在 tray-menu.html 的 --m-bg-alpha 里，用户值落成
 *   #menu-root 的内联变量压住两者。
 *
 * 取舍说明：菜单窗口每次显示都要最新数据（用量与 HUD 开关态随时在变），
 * 后端 show 前没有专门的"即将显示"事件，改用 window focus——set_focus
 * 是 show_tray_menu 的固定收尾动作，比 visibilitychange 更可靠（Tauri
 * hide/show 不一定派发 visibilitychange）。每次 focus 仅复用当天的短时缓存并
 * 强制重取当前档位；打开菜单期间每 60s 静默刷新一次。
 *
 * 尺寸栅格：Rust 侧窗口 340×600（逻辑 px），页面内容栅格见
 * tray-menu.html 顶部注释（两端账目一一对应：头部 54、标签页 42、内容
 * 区自适应、底栏 90；小屏由 Rust 缩窗，内容区滚动、底栏常驻）。
 */
import { invoke } from "@tauri-apps/api/core";
import { codexModeLabel, summarizeCodexModes } from "./codexUsage";
import type { CodexModeBreakdown } from "./types";
import { listen } from "@tauri-apps/api/event";
import { getCurrentWindow } from "@tauri-apps/api/window";
import {
  disable as disableAutostart,
  enable as enableAutostart,
  isEnabled as isAutostartEnabled,
} from "@tauri-apps/plugin-autostart";
import {
  APPEARANCE_CHANGED_EVENT,
  THEME_KEY,
  applyTrayMenuAlpha,
  loadTrayMenuAlpha,
  persistTrayMenuAlpha,
} from "./appearance";
import { LOCALE_KEY } from "./i18n/locale";
import { trayUsageCache, trayUsageRequests } from "./trayUsageRequests";
import { subscribeSyncConfigChanged } from "./syncConfigEvents";

// 禁用 WebView2 默认右键菜单（返回/刷新/打印等原生菜单）；
// 输入框类元素放行，保留复制/粘贴的原生菜单，与其他窗口入口对齐。
document.addEventListener(
  "contextmenu",
  (event) => {
    const target = event.target as HTMLElement | null;
    if (target?.closest("input, textarea, [contenteditable='true']")) return;
    event.preventDefault();
  },
  true
);

// ===== 后端契约（与 src-tauri/src/tray_menu.rs 同构，camelCase） =====

/** tray_menu_state 返回：轻量状态 */
interface TrayMenuState {
  version: string;
  readyUpdateVersion: string | null;
  hudBarEnabled: boolean;
  isUsd: boolean;
}

/** 汇总四格的数值（costUsd / costCny 二选一展示） */
interface TrayUsageSummary {
  requests: number;
  costUsd: number;
  costCny: number;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  totalTokens: number;
  cacheHitRate: number | null;
}

/** 趋势桶：bucket 为本地时间刻度 `YYYY-MM-DDTHH` / `YYYY-MM-DD` */
interface TrayUsagePoint {
  bucket: string;
  requests: number;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  tokens: number;
  costUsd: number;
  costCny: number;
}

/** tray_menu_usage 返回 */
interface TrayMenuUsage {
  evidence?: {
    cloud_tokens: number; cloud_requests: number;
    pending_tokens: number; pending_requests: number;
    pending_incomplete: boolean; last_sync_at: number; cloud_from_ms: number;
  } | null;
  range: string;
  fromMs: number;
  toMs: number;
  bucket: "hour" | "day";
  isUsd: boolean;
  summary: TrayUsageSummary;
  codexModes?: CodexModeBreakdown;
  trend: TrayUsagePoint[];
  failedSources: string[];
}

// ===== 文案 =====

type Tab = "actions" | "usage";
type TrayUsageDevice = { device_id: string; device_name: string };
type RangeKey = "today" | "7d" | "30d" | "all";
type MetricKey = "tokens" | "requests" | "cost";
type Locale = "zh" | "en";

const TABS: readonly Tab[] = ["actions", "usage"];
const METRICS: readonly MetricKey[] = ["tokens", "requests", "cost"];

/** 词典行结构（以 zh 为基准，en 必须同构） */
interface Msg {
  tabActions: string;
  tabUsage: string;
  quickActions: string;
  general: string;
  openMain: string;
  openPanel: string;
  logs: string;
  pricing: string;
  settings: string;
  updateReady: (version: string) => string;
  launchAtLogin: string;
  opacity: string;
  about: string;
  hudBar: string;
  quit: string;
  ranges: Record<RangeKey, string>;
  deviceLabel: string;
  allDevices: string;
  localDevice: string;
  unavailableDevice: string;
  deviceListUnavailable: string;
  metrics: Record<MetricKey, string>;
  totalCost: string;
  totalRequests: string;
  tokens: string;
  cacheHit: string;
  costDetail: string;
  input: string;
  output: string;
  cacheWrite: string;
  cacheRead: string;
  trend: string;
  noData: string;
  noDataSub: string;
  errorTitle: string;
  errorSub: string;
  retry: string;
  partial: string;
  settingsTitle: string;
}

/** 轻量双语词典（仅菜单内文案；语言偏好与主面板同键共享） */
const MESSAGES: Record<Locale, Msg> = {
  zh: {
    tabActions: "快捷",
    tabUsage: "用量",
    quickActions: "快捷操作",
    general: "通用",
    openMain: "打开主窗口",
    openPanel: "打开悬浮面板",
    logs: "请求日志",
    pricing: "价格设置",
    settings: "设置",
    updateReady: (version) => `新版本 ${version}`,
    launchAtLogin: "开机自启",
    opacity: "透明度",
    about: "本地优先 · 多 Agent 用量监控",
    hudBar: "灵动岛",
    quit: "退出",
    ranges: { today: "当天", "7d": "近 7 天", "30d": "近 30 天", all: "全部" },
    deviceLabel: "设备",
    allDevices: "全部设备",
    localDevice: "本机",
    unavailableDevice: "所选设备（暂不可用）",
    deviceListUnavailable: "暂时无法读取同步设备列表",
    metrics: { tokens: "Tokens", requests: "请求", cost: "成本" },
    totalCost: "总成本",
    totalRequests: "总请求数",
    tokens: "请求 Token",
    cacheHit: "缓存命中率",
    costDetail: "按本机价格折算",
    input: "输入",
    output: "输出",
    cacheWrite: "创建",
    cacheRead: "命中",
    trend: "使用趋势",
    noData: "暂无用量数据",
    noDataSub: "所选设备在这段时间内没有请求记录。",
    errorTitle: "读取用量失败",
    errorSub: "稍后重试，或打开主窗口查看请求日志。",
    retry: "重试",
    partial: "部分来源读取失败",
    settingsTitle: "设置",
  },
  en: {
    tabActions: "Actions",
    tabUsage: "Usage",
    quickActions: "Quick actions",
    general: "General",
    openMain: "Open main window",
    openPanel: "Open floating panel",
    logs: "Request logs",
    pricing: "Pricing",
    settings: "Settings",
    updateReady: (version) => `Update ${version}`,
    launchAtLogin: "Launch at login",
    opacity: "Opacity",
    about: "Local-first · multi-agent usage",
    hudBar: "Dynamic island",
    quit: "Quit",
    ranges: { today: "Today", "7d": "7 days", "30d": "30 days", all: "All" },
    deviceLabel: "Device",
    allDevices: "All devices",
    localDevice: "This device",
    unavailableDevice: "Selected device (unavailable)",
    deviceListUnavailable: "Synced devices are temporarily unavailable",
    metrics: { tokens: "Tokens", requests: "Requests", cost: "Cost" },
    totalCost: "Total cost",
    totalRequests: "Requests",
    tokens: "Request tokens",
    cacheHit: "Cache hit",
    costDetail: "local pricing",
    input: "In",
    output: "Out",
    cacheWrite: "Write",
    cacheRead: "Read",
    trend: "Usage trend",
    noData: "No usage yet",
    noDataSub: "No requests from the selected devices in this period.",
    errorTitle: "Failed to load usage",
    errorSub: "Try again, or open the main window for request logs.",
    retry: "Retry",
    partial: "Some sources failed",
    settingsTitle: "Settings",
  },
};

// ===== 偏好读写（失败静默：记忆仅锦上添花，不影响菜单使用） =====

const TAB_KEY = "agenthud-tray-tab";
const METRIC_KEY = "agenthud-tray-usage-metric";
const CACHE_TTL_MS = 30_000;
const REFRESH_MS = 60_000;
const MAX_BARS = 31;
const MAX_SERIES_BUCKETS = 10_000;

function readPref<T extends string>(
  key: string,
  options: readonly T[],
  fallback: T
): T {
  try {
    const value = localStorage.getItem(key);
    if (value && (options as readonly string[]).includes(value)) {
      return value as T;
    }
  } catch {
    /* localStorage 不可用：用默认值 */
  }
  return fallback;
}

function writePref(key: string, value: string): void {
  try {
    localStorage.setItem(key, value);
  } catch {
    /* 记不住不影响使用 */
  }
}

function detectLocale(): Locale {
  try {
    return localStorage.getItem(LOCALE_KEY) === "en" ? "en" : "zh";
  } catch {
    return "zh";
  }
}

/** 应用主题（主面板 appearance.ts loadTheme 同语义）：仅 "dark" 视为
 *  暗色，其余（含无值/损坏值/读取异常）一律亮色。纯 CSS 生效，无需重渲染 */
function applyHudTheme(): void {
  let dark = false;
  try {
    dark = localStorage.getItem(THEME_KEY) === "dark";
  } catch {
    dark = false;
  }
  document.documentElement.classList.toggle("dark", dark);
}

// ===== 运行时状态 =====

let locale: Locale = detectLocale();
let msg: Msg = MESSAGES[locale];
let activeTab: Tab = readPref(TAB_KEY, TABS, "usage");
let range: RangeKey = "today";
let deviceFilter = "all";
let devices: TrayUsageDevice[] = [];
let deviceListFailed = false;
let deviceListReqId = 0;
let metric: MetricKey = readPref(METRIC_KEY, METRICS, "tokens");
let trayState: TrayMenuState | null = null;
let hudEnabled = false;
let autostartEnabled = false;
/** 最近一次成功/失败后保留的用量数据（刷新失败时不清空） */
let usage: TrayMenuUsage | null = null;
let usageError: string | null = null;
let usageBusy = false;
/** 请求序号守卫：切档位/重新显示时只认最新一次请求 */
let usageReqId = 0;
/** 时间档位与设备范围 → 最近一次成功数据。 */
const usageCache = trayUsageCache<TrayMenuUsage>();
const usageReads = trayUsageRequests<TrayMenuUsage>();
const deviceReads = trayUsageRequests<TrayUsageDevice[]>();
let usageDay: number | undefined;
let menuActive = false;
let refreshTimer: number | null = null;

// ===== DOM 引用 =====

function byId<T extends HTMLElement>(id: string): T {
  const el = document.getElementById(id);
  if (!el) {
    throw new Error(`tray-menu 缺少元素 #${id}`);
  }
  return el as T;
}

const tabActionsEl = byId<HTMLButtonElement>("tab-actions");
const tabUsageEl = byId<HTMLButtonElement>("tab-usage");
const panelActionsEl = byId<HTMLElement>("panel-actions");
const panelUsageEl = byId<HTMLElement>("panel-usage");
const contentEl = byId<HTMLElement>("content");

const btnSettingsEl = byId<HTMLButtonElement>("btn-settings");
const btnUpdateEl = byId<HTMLButtonElement>("btn-update");
const btnOpenMainEl = byId<HTMLButtonElement>("btn-open-main");
const btnQuitEl = byId<HTMLButtonElement>("btn-quit");
const rowAutostartEl = byId<HTMLButtonElement>("row-autostart");
const rowHudEl = byId<HTMLButtonElement>("row-hud");
const alphaRangeEl = byId<HTMLInputElement>("alpha-range");
const alphaValueEl = byId<HTMLElement>("alpha-value");

const rangeGroupEl = byId<HTMLElement>("range-group");
const deviceSelectEl = byId<HTMLSelectElement>("usage-device");
const metricGroupEl = byId<HTMLElement>("metric-group");
const rangeButtons = Array.from(
  rangeGroupEl.querySelectorAll<HTMLButtonElement>("[data-range]")
);
const metricButtons = Array.from(
  metricGroupEl.querySelectorAll<HTMLButtonElement>("[data-metric]")
);

const aboutVersionEl = byId<HTMLElement>("about-version");

const usageBodyEl = byId<HTMLElement>("usage-body");
const usageLoadingEl = byId<HTMLElement>("usage-loading");
const usageEmptyEl = byId<HTMLElement>("usage-empty");
const usageErrorEl = byId<HTMLElement>("usage-error");
const usageErrorSubEl = byId<HTMLElement>("usage-error-sub");
const usageRetryEl = byId<HTMLButtonElement>("usage-retry");

const statCostEl = byId<HTMLElement>("stat-cost");
const statRequestsEl = byId<HTMLElement>("stat-requests");
const statTokensEl = byId<HTMLElement>("stat-tokens");
const statCacheEl = byId<HTMLElement>("stat-cache");
const statTokensDetailEl = byId<HTMLElement>("stat-tokens-detail");
const statCacheDetailEl = byId<HTMLElement>("stat-cache-detail");
const chartTitleEl = byId<HTMLElement>("chart-title");
const chartWarningEl = byId<HTMLElement>("chart-warning");
const chartGridEl = byId<HTMLElement>("chart-grid");
const chartBarsEl = byId<HTMLElement>("chart-bars");
const chartYLabelsEl = byId<HTMLElement>("chart-ylabels");
const chartXLabelsEl = byId<HTMLElement>("chart-xlabels");
const chartTooltipEl = byId<HTMLElement>("chart-tooltip");
const chartEl = byId<HTMLElement>("chart");

// ===== 小工具 =====

function setText(id: string, text: string): void {
  const el = document.getElementById(id);
  if (el) el.textContent = text;
}

function setSwitch(el: HTMLElement, on: boolean): void {
  el.setAttribute("aria-checked", on ? "true" : "false");
}

function shortError(error: unknown): string {
  const text = String(error).replace(/^Error:\s*/, "");
  return text.length > 160 ? text.slice(0, 157) + "…" : text;
}

function localeTag(): string {
  return locale === "zh" ? "zh-CN" : "en-US";
}

const intlFormatters: Partial<Record<Locale, Intl.NumberFormat>> = {};

function formatInt(n: number): string {
  const formatter =
    intlFormatters[locale] ??
    (intlFormatters[locale] = new Intl.NumberFormat(localeTag()));
  return formatter.format(Math.round(n));
}

/** 紧凑数量：1.2K / 13.8M / 1.4B（与主面板 formatTokens 的 K/M/B 台阶一致） */
function compact(n: number): string {
  if (!Number.isFinite(n) || n <= 0) return "0";
  const trim = (value: number) => {
    const text = value.toFixed(1);
    return text.endsWith(".0") ? text.slice(0, -2) : text;
  };
  if (n >= 1_000_000_000) return `${trim(n / 1_000_000_000)}B`;
  if (n >= 1_000_000) return `${trim(n / 1_000_000)}M`;
  if (n >= 1_000) return `${trim(n / 1_000)}K`;
  return String(Math.round(n));
}

/** 金额（汇总卡）：与主面板 formatCost 同口径，极小值保留 4 位，大额带千分位 */
function money(value: number, isUsd: boolean, digits = 2): string {
  const symbol = isUsd ? "$" : "¥";
  if (!Number.isFinite(value)) return "—";
  if (value === 0) return `${symbol}0.00`;
  const fractionDigits = value < 0.01 ? 4 : digits;
  return `${symbol}${new Intl.NumberFormat(localeTag(), {
    minimumFractionDigits: fractionDigits,
    maximumFractionDigits: fractionDigits,
  }).format(value)}`;
}

/** 坐标轴金额：千位以上用 1.2K / 3.4M 紧凑写法，窄轴标签才放得下 */
function moneyCompact(value: number, isUsd: boolean): string {
  const symbol = isUsd ? "$" : "¥";
  if (!Number.isFinite(value)) return "—";
  if (Math.abs(value) >= 1_000) return `${symbol}${compact(value)}`;
  if (value === 0) return `${symbol}0`;
  return money(value, isUsd, value < 0.01 ? 4 : value < 1 ? 2 : 0);
}

function percent(rate: number | null): string {
  if (rate == null || !Number.isFinite(rate)) return "—";
  return `${(rate * 100).toFixed(1)}%`;
}

function pad2(n: number): string {
  return String(n).padStart(2, "0");
}

// ===== 静态文案 / 标签页 / 档位 =====

function applyStaticText(): void {
  document.documentElement.lang = localeTag();
  msg = MESSAGES[locale];

  setText("tab-actions", msg.tabActions);
  setText("tab-usage", msg.tabUsage);
  setText("label-quick", msg.quickActions);
  setText("label-general", msg.general);
  setText("act-main-label", msg.openMain);
  setText("act-panel-label", msg.openPanel);
  setText("act-logs-label", msg.logs);
  setText("act-pricing-label", msg.pricing);
  setText("act-settings-label", msg.settings);
  setText("row-autostart-label", msg.launchAtLogin);
  setText("row-alpha-label", msg.opacity);
  setText("row-hud-label", msg.hudBar);
  setText("btn-open-main-label", msg.openMain);
  setText("btn-quit-label", msg.quit);
  setText("about-text", msg.about);
  setText("stat-cost-label", msg.totalCost);
  setText("stat-requests-label", msg.totalRequests);
  setText("stat-tokens-label", msg.tokens);
  setText("stat-cache-label", msg.cacheHit);
  setText("stat-cost-detail", msg.costDetail);
  setText("usage-device-label", msg.deviceLabel);
  setText("usage-empty-title", msg.noData);
  setText("usage-empty-sub", msg.noDataSub);
  setText("usage-error-title", msg.errorTitle);
  setText("usage-error-sub", msg.errorSub);
  setText("usage-retry", msg.retry);
  btnSettingsEl.title = msg.settingsTitle;
  btnSettingsEl.setAttribute("aria-label", msg.settingsTitle);

  for (const button of rangeButtons) {
    const key = button.dataset.range as RangeKey;
    button.textContent = msg.ranges[key];
  }
  for (const button of metricButtons) {
    const key = button.dataset.metric as MetricKey;
    button.textContent = msg.metrics[key];
  }
  applyTabState();
  applyRangeState();
  renderDeviceOptions();
  applyMetricState();
  renderState();
  renderUsage();
}

/**
 * 切成"下拉面板 + 内容区"的两段式：切页只改 hidden/aria-selected，不做
 * 路由；记忆偏好，下次打开直接落在上次的页。
 */
function applyTabState(): void {
  const isActions = activeTab === "actions";
  tabActionsEl.setAttribute("aria-selected", isActions ? "true" : "false");
  tabUsageEl.setAttribute("aria-selected", isActions ? "false" : "true");
  panelActionsEl.hidden = !isActions;
  panelUsageEl.hidden = isActions;
}

function applyRangeState(): void {
  for (const button of rangeButtons) {
    const selected = button.dataset.range === range;
    button.setAttribute("aria-selected", selected ? "true" : "false");
  }
}

function applyMetricState(): void {
  for (const button of metricButtons) {
    const selected = button.dataset.metric === metric;
    button.setAttribute("aria-selected", selected ? "true" : "false");
  }
}

function selectTab(next: Tab): void {
  if (activeTab === next) return;
  activeTab = next;
  writePref(TAB_KEY, next);
  applyTabState();
  hideChartTooltip();
  if (next === "usage") {
    void refreshUsageDevices();
    void fetchUsage(false);
    if (menuActive) startRefreshTimer();
  } else stopRefreshTimer();
}

function selectRange(next: RangeKey): void {
  if (range === next) return;
  range = next;
  applyRangeState();
  refreshSelectedUsage();
}

function refreshSelectedUsage(force = false): void {
  hideChartTooltip();
  void fetchUsage(force);
}

function renderDeviceOptions(): void {
  const options = [
    new Option(msg.allDevices, "all"),
    new Option(msg.localDevice, "local"),
    ...devices.map((device) =>
      new Option(`${device.device_name} · ${device.device_id.slice(0, 6)}`, device.device_id)),
  ];
  if (!options.some((option) => option.value === deviceFilter)) {
    options.push(new Option(msg.unavailableDevice, deviceFilter));
  }
  deviceSelectEl.replaceChildren(...options);
  deviceSelectEl.value = deviceFilter;
  deviceSelectEl.title = deviceListFailed ? msg.deviceListUnavailable : "";
}

async function refreshUsageDevices(): Promise<void> {
  const reqId = ++deviceListReqId;
  try {
    const available = await deviceReads.run("devices", () =>
      invoke<TrayUsageDevice[]>("tray_menu_usage_devices"));
    if (reqId !== deviceListReqId) return;
    devices = available;
    deviceListFailed = false;
  } catch {
    if (reqId !== deviceListReqId) return;
    deviceListFailed = true;
  }
  renderDeviceOptions();
}

function selectMetric(next: MetricKey): void {
  if (metric === next) return;
  metric = next;
  writePref(METRIC_KEY, next);
  applyMetricState();
  hideChartTooltip();
  renderChart();
}

// ===== 菜单透明度（快捷页 · 通用）=====

/** 滑块位置 + 百分比读数：range 刻度是 40~100 的整数（见 tray-menu.html，
 *  与 appearance.ts 的 MIN_TRAY_MENU_ALPHA = 0.4 一一对应） */
function paintMenuAlpha(alpha: number): void {
  const pct = Math.round(alpha * 100);
  alphaRangeEl.value = String(pct);
  alphaValueEl.textContent = `${pct}%`;
  alphaRangeEl.setAttribute("aria-valuetext", `${pct}%`);
}

/** 读偏好 → 写 --m-bg-alpha + 刷滑块。启动 / 每次显示 / 主题切换后各调一次
 *  （主题切换会换缺省值：亮 76% / 暗 82%，用户存过值则两套都用用户值） */
function syncMenuAlpha(): void {
  const alpha = loadTrayMenuAlpha();
  applyTrayMenuAlpha(alpha);
  paintMenuAlpha(alpha);
}

// ===== 状态 / 开关 =====

function renderState(): void {
  if (trayState) {
    aboutVersionEl.textContent = `v${trayState.version}`;
  }
  const readyVersion = trayState?.readyUpdateVersion;
  btnUpdateEl.hidden = !readyVersion;
  btnUpdateEl.textContent = readyVersion ? msg.updateReady(readyVersion) : "";
  setSwitch(rowHudEl, hudEnabled);
  setSwitch(rowAutostartEl, autostartEnabled);
}

let stateRequestId = 0;

async function refreshState(): Promise<void> {
  const requestId = ++stateRequestId;
  try {
    const next = await invoke<TrayMenuState>("tray_menu_state");
    if (requestId !== stateRequestId) return;
    trayState = next;
    hudEnabled = trayState.hudBarEnabled;
    renderState();
  } catch {
    /* 静默：保持上次显示（版本显示 v– 也不影响操作） */
  }
}

let autostartRequestId = 0;
async function refreshAutostart(): Promise<void> {
  const id = ++autostartRequestId;
  try {
    const enabled = await isAutostartEnabled();
    if (id !== autostartRequestId) return;
    autostartEnabled = enabled;
    renderState();
  } catch {
    /* 插件不可用/无权限：保持关闭显示，不阻断菜单 */
  }
}

async function toggleAutostart(): Promise<void> {
  autostartRequestId++;
  const next = !autostartEnabled;
  autostartEnabled = next;
  renderState();
  try {
    if (next) {
      await enableAutostart();
    } else {
      await disableAutostart();
    }
  } catch {
    // 失败回滚：菜单不弹额外错误层，保持与设置页相同的"只显示最终真态"
    autostartEnabled = !next;
    renderState();
  }
}

function toggleHud(): void {
  const next = !hudEnabled;
  hudEnabled = next;
  renderState();
  // 后端切换成功会广播 zbar://hud-bar-state；失败则回滚本地态
  invoke("tray_menu_action", { action: "hud-toggle" }).catch(() => {
    hudEnabled = !next;
    renderState();
  });
}

function runAction(action: string): void {
  invoke("tray_menu_action", { action }).catch(() => {
    /* 后端失败只记日志；菜单已由后端 hide，不阻塞下一次操作 */
  });
}

// ===== 用量取数 =====

async function fetchUsage(force: boolean): Promise<void> {
  const requestedRange = range;
  const requestedDevice = deviceFilter;
  const cacheKey = `${requestedRange}:${requestedDevice}`;
  // Relative ranges change at local midnight, even while the menu stays open.
  const day = new Date().setHours(0, 0, 0, 0);
  if (usageDay !== day) {
    usageDay = day;
    usageReads.clear();
    usageCache.clear();
  }
  const cached = usageCache.get(cacheKey);
  const reqId = ++usageReqId;
  if (!force && !usageReads.has(cacheKey) && cached && Date.now() - cached.at < CACHE_TTL_MS) {
    usage = cached.data;
    usageError = null;
    usageBusy = false;
    renderUsage();
    return;
  }

  usageBusy = true;
  usageError = null;
  usage = cached?.data ?? null;
  renderUsage();

  try {
    const data = await usageReads.run(cacheKey, () =>
      invoke<TrayMenuUsage>("tray_menu_usage", {
        range: requestedRange,
        deviceFilter: requestedDevice,
      }));
    if (reqId !== usageReqId) return;
    usage = data;
    usageError = null;
    if (data.failedSources.length === 0) {
      usageCache.set(cacheKey, { data, at: Date.now() });
    } else {
      usageCache.delete(cacheKey);
    }
  } catch (error) {
    if (reqId !== usageReqId) return;
    usageError = shortError(error);
    // 有上次成功值就继续展示（静默刷新失败不清空）；否则落到错误态
    usage = cached?.data ?? null;
  } finally {
    if (reqId === usageReqId) {
      usageBusy = false;
      renderUsage();
    }
  }
}

// ===== 用量渲染 =====

let deviceCheck = 0;
function renderEvidence(data: TrayMenuUsage) {
  const e = data.evidence;
  const text = evidenceText[locale];
  const total = { tokens: data.summary.totalTokens, requests: data.summary.requests };
  const split = splitUsage(total, e ? [{
    combined: { tokens: e.cloud_tokens + e.pending_tokens, requests: e.cloud_requests + e.pending_requests },
    pending: { tokens: e.pending_tokens, requests: e.pending_requests }, incomplete: e.pending_incomplete,
  }] : []);
  const state = usageBusy ? text.syncing : usageError ? text.cached :
    !split || e === undefined ? text.unavailable : data.failedSources.length ? text.partial :
    !e ? text.local : deviceFilter === "all" ? text.ready : text.selected;
  setText("usage-evidence-title", text.title + " · " + state);
  const rows = byId<HTMLElement>("usage-evidence-rows");
  rows.replaceChildren();
  const line = (label: string, count: UsageCount) => {
    const row = document.createElement("div");
    const term = document.createElement("dt");
    const value = document.createElement("dd");
    term.textContent = label;
    value.textContent = evidenceCount(count, locale);
    row.append(term, value);
    rows.append(row);
  };
  const note: string[] = [];
  const check = byId<HTMLButtonElement>("usage-check");
  check.hidden = true;
  check.disabled = false;
  setText("usage-devices-result", "");
  if (!usageBusy && !usageError && split && e !== undefined) {
    if (e) {
      line(text.cloud, split.cloud);
      if (data.range === "all" && e.cloud_from_ms > 0) {
        note.push(text.since + " · " + new Date(e.cloud_from_ms).toLocaleString(locale));
      }
      if (deviceFilter === "all") {
        line(text.pending, split.pending);
        line(text.extra, split.local);
        note.push(text.note);
        if (e.pending_incomplete) note.push(text.pendingError);
        check.hidden = !split.cloud.requests || !(e.cloud_from_ms || data.fromMs);
      }
      note.push(text.last + " · " + (e.last_sync_at > 0 ? new Date(e.last_sync_at).toLocaleString(locale) : text.never));
    } else {
      line(text.local, total);
      note.push(text.disabled);
      if (data.failedSources.includes("remote")) note.push(text.failed);
    }
  }
  setText("usage-evidence-note", note.join(" "));
  setText("usage-reload", text.retry);
  setText("usage-sync", text.sync);
  check.textContent = text.devices;
  check.onclick = async () => {
    if (!split || check.hidden || !(e?.cloud_from_ms || data.fromMs)) return;
    const id = ++deviceCheck;
    const current = () => deviceCheck === id && usage === data;
    check.disabled = true;
    setText("usage-devices-result", text.checking);
    try {
      const list = await checkDeviceUsage({
        from: e?.cloud_from_ms ?? data.fromMs,
        to: data.toMs, expected: split.cloud,
      }, current);
      if (current()) setText("usage-devices-result", [text.contributors + " · " + list.length,
        ...list.map(d => (d.name || "—") + (d.local ? " · " + text.thisDevice : "") + " · " + evidenceCount(d.usage, locale))].join("\n"));
    } catch {
      if (current()) setText("usage-devices-result", text.changed);
    } finally {
      if (current()) check.disabled = false;
    }
  };
}

function renderUsage(): void {
  deviceCheck++;
  const showBody = usage != null && usage.summary.requests > 0;
  const noDataError = !showBody && (usageError || failedSourcesMessage());
  const showPlaceholder = usage == null && !noDataError;

  usageBodyEl.hidden = !showBody;
  usageBodyEl.classList.toggle("is-busy", usageBusy && showBody);
  usageLoadingEl.hidden = !showPlaceholder;
  usageEmptyEl.hidden = usage == null || showBody || !!noDataError;
  usageErrorEl.hidden = !noDataError;

  if (noDataError) {
    usageErrorSubEl.textContent = noDataError;
  }

  if (showBody && usage) {
    renderEvidence(usage);
    renderStats(usage);
    renderChart();
  } else {
    clearChart();
    chartTooltipEl.replaceChildren();
    byId<HTMLButtonElement>("usage-check").onclick = null;
    byId("usage-evidence-rows").replaceChildren();
    setText("usage-devices-result", "");
    renderCodexModes(undefined);
  }
  renderWarning();
}

/** 失败来源的展示名：remote 对用户说「同步设备」，其余来源名本身可读 */
function sourceLabel(source: string): string {
  if (source === "remote") {
    return locale === "zh" ? "同步设备" : "synced devices";
  }
  if (source === "remote_trend") {
    return locale === "zh" ? "同步趋势与汇总不一致" : "synced trend does not match totals";
  }
  return source;
}

function failedSourcesMessage(): string {
  return usage?.failedSources.length
    ? `${msg.partial}: ${usage.failedSources.map(sourceLabel).join(", ")}`
    : "";
}

function renderWarning(): void {
  const message = failedSourcesMessage() || (usage && usageError) || "";
  chartWarningEl.hidden = !message;
  chartWarningEl.title = message;
}

function renderStats(data: TrayMenuUsage): void {
  const summary = data.summary;
  const cost = data.isUsd ? summary.costUsd : summary.costCny;
  statCostEl.textContent = money(cost, data.isUsd);
  statRequestsEl.textContent =
    summary.requests >= 1_000_000
      ? compact(summary.requests)
      : formatInt(summary.requests);
  statTokensEl.textContent = compact(summary.totalTokens);
  statTokensEl.title = formatInt(summary.totalTokens);
  statCacheEl.textContent = percent(summary.cacheHitRate);
  statTokensDetailEl.textContent = `${msg.input} ${compact(
    summary.inputTokens
  )} · ${msg.output} ${compact(summary.outputTokens)}`;
  statCacheDetailEl.textContent = `${msg.cacheWrite} ${compact(
    summary.cacheWriteTokens
  )} · ${msg.cacheRead} ${compact(summary.cacheReadTokens)}`;
  renderCodexModes(data.codexModes);
}

function renderCodexModes(usage: CodexModeBreakdown | undefined): void {
  const section = document.getElementById("usage-codex-modes");
  const title = document.getElementById("usage-codex-modes-title");
  const rows = document.getElementById("usage-codex-mode-rows");
  const note = document.getElementById("usage-codex-mode-note");
  if (!section || !title || !rows || !note) return;
  if (!usage || (usage.requests <= 0 && usage.totalTokens <= 0)) {
    section.hidden = true;
    rows.replaceChildren();
    return;
  }
  const english = locale === "en";
  section.hidden = false;
  const fastTokens = compact(usage.modes.fast?.total_tokens ?? 0);
  title.textContent = `${english ? "Codex modes" : "Codex 请求模式"} · Fast ${fastTokens} Token`;
  const { modes, unclassified } = summarizeCodexModes(usage.modes, usage.requests, usage.totalTokens);
  rows.replaceChildren(...modes.map((row) => {
    const item = document.createElement("div");
    const name = document.createElement("dt");
    const data = document.createElement("dd");
    name.textContent = codexModeLabel(row.mode);
    data.textContent = `${formatInt(row.requests)} ${english ? "requests" : "次"} · ${compact(row.tokens)} Token`;
    item.append(name, data);
    return item;
  }));
  note.hidden = !unclassified;
  if (unclassified) {
    const count = formatInt(unclassified.requests);
    const tokens = compact(unclassified.tokens);
    note.textContent = english
      ? `Requests without mode evidence: ${count} · ${tokens} tokens`
      : `另有 ${count} 次请求缺少模式证据 · ${tokens} Token`;
  }
}

// ===== 趋势图（纯 DOM/CSS 柱状图） =====

interface ChartPoint {
  key: string;
  label: string;
  fullLabel: string;
  tokens: number;
  requests: number;
  costUsd: number;
  costCny: number;
}

interface ChartSlot extends ChartPoint {
  value: number;
}

/** 解析后端桶键（本地时间，不带时区后缀） */
function parseBucket(key: string, bucket: "hour" | "day"): Date | null {
  if (bucket === "hour") {
    const [datePart, hourPart] = key.split("T");
    if (!datePart) return null;
    const [year, month, day] = datePart.split("-").map(Number);
    const hour = Number(hourPart ?? 0);
    if (!year || !month || !day || Number.isNaN(hour)) return null;
    return new Date(year, month - 1, day, hour, 0, 0, 0);
  }
  const [year, month, day] = key.split("-").map(Number);
  if (!year || !month || !day) return null;
  return new Date(year, month - 1, day, 0, 0, 0, 0);
}

function bucketKey(date: Date, bucket: "hour" | "day"): string {
  const day = `${date.getFullYear()}-${pad2(date.getMonth() + 1)}-${pad2(
    date.getDate()
  )}`;
  return bucket === "hour" ? `${day}T${pad2(date.getHours())}` : day;
}

const MONTHS_EN = [
  "Jan",
  "Feb",
  "Mar",
  "Apr",
  "May",
  "Jun",
  "Jul",
  "Aug",
  "Sep",
  "Oct",
  "Nov",
  "Dec",
];

function fullBucketLabel(date: Date, bucket: "hour" | "day"): string {
  if (locale === "zh") {
    const day = `${date.getMonth() + 1}月${date.getDate()}日`;
    return bucket === "hour"
      ? `${day} ${pad2(date.getHours())}:00`
      : `${date.getFullYear()}年${day}`;
  }
  const day = `${MONTHS_EN[date.getMonth()]} ${date.getDate()}`;
  return bucket === "hour"
    ? `${day}, ${pad2(date.getHours())}:00`
    : `${day}, ${date.getFullYear()}`;
}

function localDateParts(date: Date): [number, number, number] {
  return [date.getFullYear(), date.getMonth(), date.getDate()];
}

/** 补齐空桶：从区间起点到终点按小时/日逐格走，缺数据的桶补 0 */
function buildSeries(data: TrayMenuUsage): ChartPoint[] {
  if (data.trend.length === 0) return [];
  const first = parseBucket(data.trend[0].bucket, data.bucket);
  if (!first) return [];
  const byBucket = new Map(
    data.trend.map((point) => [point.bucket, point] as const)
  );

  if (data.bucket === "hour") {
    const start = data.fromMs > 0 ? new Date(data.fromMs) : first;
    const end = new Date(data.toMs);
    if (start.getTime() > end.getTime()) return [];
    const points: ChartPoint[] = [];
    const seen = new Set<string>();
    // 当天小时只沿真实时间轴扫到当前小时；30/45 分钟跳变、重复小时与
    // 缺失小时都由时间轴本身表达，按本地小时键去重后只留一个标签。
    const scanStart = Math.floor(start.getTime() / 60_000) * 60_000;
    const scanEnd = end.getTime();
    const maxScanSteps = MAX_SERIES_BUCKETS * 60;
    for (
      let scanMs = scanStart, guard = 0;
      scanMs <= scanEnd &&
      guard < maxScanSteps &&
      points.length < MAX_SERIES_BUCKETS;
      scanMs += 60_000, guard += 1
    ) {
      const cursor = new Date(scanMs);
      const key = bucketKey(cursor, "hour");
      if (seen.has(key)) continue;
      seen.add(key);
      const item = byBucket.get(key);
      points.push({
        key,
        label: `${pad2(cursor.getHours())}:00`,
        fullLabel: fullBucketLabel(cursor, "hour"),
        tokens: item?.tokens ?? 0,
        requests: item?.requests ?? 0,
        costUsd: item?.costUsd ?? 0,
        costCny: item?.costCny ?? 0,
      });
    }
    return points;
  }

  const startSource = data.fromMs > 0 ? new Date(data.fromMs) : first;
  const startParts = localDateParts(startSource);
  const endParts = localDateParts(new Date(data.toMs));
  const startUtc = Date.UTC(startParts[0], startParts[1], startParts[2]);
  const endUtc = Date.UTC(endParts[0], endParts[1], endParts[2]);
  if (startUtc > endUtc) return [];
  const start = new Date(startParts[0], startParts[1], startParts[2]);
  const end = new Date(endParts[0], endParts[1], endParts[2]);
  // 跨半年以上的日序列在 X 轴用「年-月」，避免「全部」档 05-23 到底
  // 是哪一年看不出来、也避免 8 位日期标签互相重叠；7/30 天档仍用
  // MM-DD，保持标签短。
  const longSpan = end.getTime() - start.getTime() > 180 * 86_400_000;
  const points: ChartPoint[] = [];
  // 日游标用 UTC 日历只推进日期，再按本地日期构造标签，避免夏令时
  // 偏移累计。整天被跳过时本地日期对不上，跳过该格。
  const cursor = new Date(startUtc);
  for (
    let guard = 0;
    guard < MAX_SERIES_BUCKETS && cursor.getTime() <= endUtc;
    guard += 1
  ) {
    const year = cursor.getUTCFullYear();
    const month = cursor.getUTCMonth();
    const day = cursor.getUTCDate();
    const localDate = new Date(year, month, day);
    if (
      localDate.getFullYear() === year &&
      localDate.getMonth() === month &&
      localDate.getDate() === day
    ) {
      const key = bucketKey(localDate, "day");
      const item = byBucket.get(key);
      points.push({
        key,
        label: longSpan
          ? `${String(localDate.getFullYear()).slice(2)}-${pad2(
              localDate.getMonth() + 1
            )}`
          : `${pad2(localDate.getMonth() + 1)}-${pad2(localDate.getDate())}`,
        fullLabel: fullBucketLabel(localDate, "day"),
        tokens: item?.tokens ?? 0,
        requests: item?.requests ?? 0,
        costUsd: item?.costUsd ?? 0,
        costCny: item?.costCny ?? 0,
      });
    }
    cursor.setUTCDate(cursor.getUTCDate() + 1);
  }
  return points;
}

/** 超过 31 根就把相邻桶并成一根（求和），与 CC Switch 的 31 根上限同思路 */
function mergeSeries(points: ChartPoint[]): ChartPoint[] {
  if (points.length <= MAX_BARS) return points;
  const size = Math.ceil(points.length / MAX_BARS);
  const merged: ChartPoint[] = [];
  for (let i = 0; i < points.length; i += size) {
    const chunk = points.slice(i, i + size);
    const first = chunk[0];
    const last = chunk[chunk.length - 1];
    if (!first || !last) continue;
    merged.push({
      key: first.key,
      label: first.label,
      fullLabel:
        chunk.length > 1
          ? `${first.fullLabel} – ${last.fullLabel}`
          : first.fullLabel,
      tokens: chunk.reduce((sum, point) => sum + point.tokens, 0),
      requests: chunk.reduce((sum, point) => sum + point.requests, 0),
      costUsd: chunk.reduce((sum, point) => sum + point.costUsd, 0),
      costCny: chunk.reduce((sum, point) => sum + point.costCny, 0),
    });
  }
  return merged;
}

function niceMax(value: number): number {
  if (!Number.isFinite(value) || value <= 0) return 1;
  const exponent = Math.floor(Math.log10(value));
  const base = 10 ** exponent;
  const normalized = value / base;
  const factor =
    normalized <= 1 ? 1 : normalized <= 2 ? 2 : normalized <= 5 ? 5 : 10;
  return factor * base;
}

function metricValue(point: ChartPoint, isUsd: boolean): number {
  if (metric === "tokens") return point.tokens;
  if (metric === "requests") return point.requests;
  return isUsd ? point.costUsd : point.costCny;
}

function formatMetricValue(value: number, isUsd: boolean): string {
  if (metric === "tokens") return compact(value);
  if (metric === "requests") return formatInt(value);
  return money(value, isUsd);
}

function formatAxisValue(value: number, isUsd: boolean): string {
  if (metric === "tokens" || metric === "requests") return compact(value);
  return moneyCompact(value, isUsd);
}

function clearChart(): void {
  chartBarsEl.replaceChildren();
  chartGridEl.replaceChildren();
  chartYLabelsEl.replaceChildren();
  chartXLabelsEl.replaceChildren();
  hideChartTooltip();
}

function hideChartTooltip(): void {
  chartTooltipEl.hidden = true;
}

function showChartTooltip(
  slot: HTMLElement,
  point: ChartSlot,
  isUsd: boolean
): void {
  const bar = slot.firstElementChild;
  if (!bar) return;
  const chartRect = chartEl.getBoundingClientRect();
  const slotRect = slot.getBoundingClientRect();
  const barRect = bar.getBoundingClientRect();
  const left = slotRect.left - chartRect.left + slotRect.width / 2;
  const top = barRect.top - chartRect.top - 5;
  chartTooltipEl.style.left = `${Math.min(
    Math.max(left, 46),
    Math.max(46, chartRect.width - 8)
  )}px`;
  chartTooltipEl.style.top = `${Math.max(top, 18)}px`;
  const label = document.createElement("div");
  label.className = "tt-label";
  label.textContent = point.fullLabel;
  const value = document.createElement("div");
  value.className = "tt-value";
  value.textContent = formatMetricValue(point.value, isUsd);
  chartTooltipEl.replaceChildren(label, value);
  chartTooltipEl.hidden = false;
}

function renderChart(): void {
  const data = usage;
  if (!data) {
    clearChart();
    return;
  }
  const rangeLabel =
    msg.ranges[data.range as RangeKey] ?? msg.ranges[range];
  chartTitleEl.textContent = `${msg.trend} · ${rangeLabel}`;
  renderWarning();

  const points = mergeSeries(buildSeries(data));
  const isUsd = data.isUsd;
  const slots: ChartSlot[] = points.map((point) => ({
    ...point,
    value: metricValue(point, isUsd),
  }));
  const maxRaw = slots.reduce((max, point) => Math.max(max, point.value), 0);
  const max = maxRaw > 0 ? niceMax(maxRaw) : 1;

  // 网格 + Y 轴：0 / 50% / 100% 三条线，刻度用紧凑数量
  chartGridEl.replaceChildren();
  chartYLabelsEl.replaceChildren();
  const ticks = maxRaw > 0 ? [0, 0.5, 1] : [];
  for (const frac of ticks) {
    const line = document.createElement("div");
    line.className = "chart-grid-line";
    line.style.bottom = `${frac * 100}%`;
    chartGridEl.append(line);
    const label = document.createElement("span");
    label.className = "chart-ylabel";
    label.style.bottom = `${frac * 100}%`;
    label.textContent = formatAxisValue(max * frac, isUsd);
    chartYLabelsEl.append(label);
  }

  // 柱体
  chartBarsEl.replaceChildren();
  for (const point of slots) {
    const slot = document.createElement("div");
    slot.className = "chart-bar-slot";
    const bar = document.createElement("div");
    bar.className = "chart-bar";
    const ratio = max > 0 ? point.value / max : 0;
    if (point.value <= 0) {
      bar.classList.add("is-zero");
      bar.style.height = "1px";
    } else {
      bar.style.height = `${Math.min(100, Math.max(ratio * 100, 1.5))}%`;
    }
    slot.append(bar);
    slot.addEventListener("pointerenter", () => {
      showChartTooltip(slot, point, isUsd);
    });
    slot.addEventListener("pointerleave", hideChartTooltip);
    chartBarsEl.append(slot);
  }

  // X 轴：固定 5 个位置（首/尾对齐，避免文字出界）
  chartXLabelsEl.replaceChildren();
  if (slots.length > 0) {
    // 小时桶按 4 小时间隔取标签（00/04/08/12 + 末尾当前时刻），比均分
    // 4 段更符合看时间的直觉；日桶仍按首尾 + 均分 4 段。
    const indices = Array.from(
      new Set(
        data.bucket === "hour" && slots.length >= 8
          ? [0, 4, 8, 12, slots.length - 1].filter(
              (index) => index < slots.length
            )
          : [0, 0.25, 0.5, 0.75, 1].map((frac) =>
              Math.round((slots.length - 1) * frac)
            )
      )
    );
    indices.forEach((index, order) => {
      const point = slots[index];
      if (!point) return;
      const label = document.createElement("span");
      label.className = "chart-xlabel";
      if (order === 0) label.classList.add("is-first");
      if (index === slots.length - 1) label.classList.add("is-last");
      label.style.left =
        slots.length > 1 ? `${(index / (slots.length - 1)) * 100}%` : "0%";
      label.textContent = point.label;
      chartXLabelsEl.append(label);
    });
  }
  hideChartTooltip();
}

// ===== 事件绑定 =====

function visibleNavItems(): HTMLElement[] {
  return Array.from(
    document.querySelectorAll<HTMLElement>("[data-nav]")
  ).filter(
    (el) =>
      !el.hasAttribute("disabled") &&
      el.closest("[hidden]") == null &&
      el.getClientRects().length > 0
  );
}

function bindEvents(): void {
  tabActionsEl.addEventListener("click", () => selectTab("actions"));
  tabUsageEl.addEventListener("click", () => selectTab("usage"));
  deviceSelectEl.addEventListener("change", () => {
    deviceFilter = deviceSelectEl.value;
    refreshSelectedUsage();
  });

  for (const button of rangeButtons) {
    button.addEventListener("click", () => {
      selectRange(button.dataset.range as RangeKey);
    });
  }
  for (const button of metricButtons) {
    button.addEventListener("click", () => {
      selectMetric(button.dataset.metric as MetricKey);
    });
  }

  for (const row of document.querySelectorAll<HTMLElement>("[data-action]")) {
    row.addEventListener("click", () => {
      const action = row.dataset.action;
      if (action) runAction(action);
    });
  }

  btnSettingsEl.addEventListener("click", () => runAction("open-main-settings"));
  btnOpenMainEl.addEventListener("click", () => runAction("open-main"));
  btnQuitEl.addEventListener("click", () => runAction("quit"));
  byId("usage-reload").addEventListener("click", () => void fetchUsage(true));
  byId("usage-evidence").addEventListener("toggle", event => {
    if (!(event.currentTarget as HTMLDetailsElement).open) {
      deviceCheck++;
      byId<HTMLButtonElement>("usage-check").disabled = false;
      setText("usage-devices-result", "");
    }
  });
  usageRetryEl.addEventListener("click", () => void fetchUsage(true));

  rowAutostartEl.addEventListener("click", () => void toggleAutostart());
  rowHudEl.addEventListener("click", toggleHud);

  // 透明度滑块：拖动即时生效（input），松手才落盘（change，一次拖动只写一次）
  alphaRangeEl.addEventListener("input", () => {
    const alpha = Number(alphaRangeEl.value) / 100;
    applyTrayMenuAlpha(alpha);
    paintMenuAlpha(alpha);
  });
  alphaRangeEl.addEventListener("change", () => {
    persistTrayMenuAlpha(Number(alphaRangeEl.value) / 100);
  });

  contentEl.addEventListener("scroll", hideChartTooltip, { passive: true });

  document.addEventListener("keydown", (event) => {
    if (event.key === "Escape") {
      event.preventDefault();
      hideWindow();
      return;
    }
    if (event.target instanceof HTMLInputElement || event.target instanceof HTMLSelectElement) return;
    if (event.key !== "ArrowDown" && event.key !== "ArrowUp") return;
    const items = visibleNavItems();
    if (items.length === 0) return;
    event.preventDefault();
    const current = document.activeElement as HTMLElement | null;
    const index = current ? items.indexOf(current) : -1;
    const step = event.key === "ArrowDown" ? 1 : -1;
    const next =
      index < 0
        ? step > 0
          ? 0
          : items.length - 1
        : (index + step + items.length) % items.length;
    items[next]?.focus();
  });

  window.addEventListener("focus", onShown);
  const pause = () => {
    if (!menuActive) return;
    menuActive = false;
    stopRefreshTimer();
    stateRequestId++;
    autostartRequestId++;
    releaseUsage();
    usageCache.pause(`today:${deviceFilter}`, Date.now(), CACHE_TTL_MS);
  };
  window.addEventListener("blur", pause);
  document.addEventListener("visibilitychange", () => {
    if (document.hidden) pause();
    else if (document.hasFocus()) onShown();
  });
}

function hideWindow(): void {
  // 收起统一走 Rust 命令（hide + 挂空闲销毁调度，120s 无再次使用自动
  // 销毁窗口释放 WebView）；失败再兜底直接 hide（无调度，窗口留待下次
  // 弹出/收起刷新调度）
  invoke("tray_menu_action", { action: "close" }).catch(() => {
    void getCurrentWindow().hide().catch(() => {
      /* 权限/窗口异常：忽略，Rust 侧还会按失焦收起 */
    });
  });
}

// ===== 显示生命周期 =====

function releaseUsage(): void {
  usageReqId++;
  deviceListReqId++;
  usageReads.clear();
  deviceReads.clear();
  usageBusy = false;
  usage = null;
  usageError = null;
  devices = [];
  deviceListFailed = false;
  renderDeviceOptions();
  renderUsage();
}

function stopRefreshTimer(): void {
  if (refreshTimer != null) {
    window.clearInterval(refreshTimer);
    refreshTimer = null;
  }
}

function startRefreshTimer(): void {
  stopRefreshTimer();
  refreshTimer = window.setInterval(() => {
    if (menuActive && !document.hidden && activeTab === "usage") void fetchUsage(true);
  }, REFRESH_MS);
}

function onShown(): void {
  if (menuActive || document.hidden) return;
  menuActive = true;
  // 事件可能因窗口隐藏/页面重载错过：每次显示再校一次主题与语言偏好
  applyHudTheme();
  // 主题可能换了（亮/暗缺省透明度不同），同时兜住其他窗口写入的新值
  syncMenuAlpha();
  const nextLocale = detectLocale();
  if (nextLocale !== locale) {
    locale = nextLocale;
    msg = MESSAGES[locale];
    applyStaticText();
  }
  // 每次右键显示都回到「当天」档（用户偏好：默认先看今天）；档位不落
  // localStorage，本次菜单打开期间仍可自由切到 7/30/全部。
  range = "today";
  applyRangeState();
  hideChartTooltip();
  // stale-while-revalidate：先把上次缓存立刻画出来（再次右键时不再先闪
  // 骨架屏），同时 force 重取；「全部」档要串行查多段远端，这一点对
  // 体感尤其重要。拉取失败时缓存数据继续展示，由 chart 警示角标提示。
  usageReqId += 1;
  usageBusy = false;
  usageError = null;
  if (activeTab === "usage") {
    void refreshUsageDevices();
    refreshSelectedUsage(true);
  }
  void refreshState();
  void refreshAutostart();
  if (activeTab === "usage") startRefreshTimer();
}

// ===== 启动 =====

function main(): void {
  applyHudTheme();
  syncMenuAlpha();
  applyStaticText();
  bindEvents();
  subscribeSyncConfigChanged(() => {
    usageCache.clear();
    releaseUsage();
    if (activeTab === "usage" && menuActive && !document.hidden && document.hasFocus()) {
      void refreshUsageDevices();
      refreshSelectedUsage(true);
    }
  });

  // 外观同步流：主面板语言/主题切换后广播 zbar://appearance-changed
  // （无 payload，接收方重读 localStorage 自行对比）。语言变化：重读词典
  // + 全量重渲染；主题变化：applyHudTheme 切 .dark，纯 CSS 生效。
  void listen(APPEARANCE_CHANGED_EVENT, () => {
    applyHudTheme();
    // 主题切换会换裸缺省透明度（亮 76% / 暗 82%），同步重算一次
    syncMenuAlpha();
    const next = detectLocale();
    if (next !== locale) {
      locale = next;
      msg = MESSAGES[locale];
      applyStaticText();
      renderState();
    }
  }).catch(() => {
    /* 静默：保持启动时读取的语言与主题 */
  });

  // 灵动岛开关事件：面板顶部按钮 / 托盘 / 异常销毁都会广播，
  // 打开着菜单时实时同步底栏开关
  void listen<{ enabled: boolean }>("zbar://island-state", (event) => {
    if (typeof event.payload?.enabled === "boolean") {
      hudEnabled = event.payload.enabled;
      renderState();
    }
  }).catch(() => {
    /* 静默：开关仍可通过菜单操作，事件只是被动同步 */
  });

  void listen("zbar://tray-update-ready", () => {
    if (menuActive) void refreshState();
  }).catch(() => {});

  // 预热窗口等第一次显示后再读状态，避免启动与 focus 重复查询。
  renderUsage();

  // 页面在窗口已显示后才加载时 focus 事件可能已错过：补一次
  if (document.hasFocus()) {
    window.setTimeout(() => { if (document.hasFocus()) onShown(); }, 0);
  }
}

void main();
