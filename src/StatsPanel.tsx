import { useCallback, useEffect, useMemo, useRef, useState, Fragment } from "react";
import { UPDATE_READY_KEY, UPDATE_READY_EVENT } from "./updater";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { getVersion } from "@tauri-apps/api/app";
import { listen } from "@tauri-apps/api/event";
import { openUrl } from "@tauri-apps/plugin-opener";
import type {
  CredentialKind,
  Currency,
  PricingConfig,
  StatsTab,
} from "./types";
import { getHudBarState, onHudBarState, setHudBarEnabled } from "./hudBar";
import { fetchPin, openMainWindow, setPin, selectableRemoteDevices } from "./api";
import { useDataCache } from "./DataCache";
import { QuotaPanel } from "./QuotaPanel";
import { RangePicker } from "./RangePicker";
import { ZaiStatsContent } from "./ZaiStatsContent";
import { ModelSpeedPanel, SpeedScopeToggle, type SpeedScope } from "./ModelSpeedPanel";
import { CodexPanel } from "./CodexPanel";
import { ClaudePanel } from "./ClaudePanel";
import { CursorPanel } from "./CursorPanel";
import { KimiPanel } from "./KimiPanel";
import { CopilotQuotaSection } from "./CopilotQuotaSection";
import { AgentUsagePanel } from "./AgentUsagePanel";
import { DshPanel } from "./DshPanel";
import { OpencodePanel } from "./OpencodePanel";
import { MinimaxPanel } from "./MinimaxPanel";
import { SummaryTab } from "./SummaryTab";
import { ProjectsPanel } from "./ProjectsPanel";
import { GenericQuotaPanel, ProviderQuotaSection } from "./GenericQuotaPanel";
import { ProviderAccountsSection } from "./ProviderAccountsSection";
import { AddServiceMenu } from "./AddServiceMenu";
import { DropdownMenu } from "./DropdownMenu";
import { BrandTile } from "./BrandTile";
import { CredentialFormDialog } from "./CredentialsCard";
import { credentialFormTraits, regionOptionsFor } from "./CredentialFormFields";
import { kimiOAuthFlow } from "./deviceLogin";
import { usePanelStickyWhile } from "./usePanelStickyWhile";
import { addProviderCredential } from "./api";
import type { BrandIconName } from "./BrandIcon";
import {
  AGENT_VISIBILITY_OPTIONS,
  AGENT_COLOR,
  CREDENTIAL_AGENT_KIND,
  enableAgentByCredential,
  isAgentManuallyDisabled,
  isCredentialAgent,
  isPurePreferenceAgent,
  notifyCredentialsChanged,
  type AgentVisibility,
  type CredentialAgentId,
} from "./agentVisibility";
import {
  APPEARANCE_CHANGED_EVENT,
  loadTheme,
  toggleTheme,
  type Theme,
} from "./appearance";
import { requestLayoutEdit } from "./layoutEditor";
import { useI18n } from "./i18n";
import { dateLocale } from "./i18n/locale";
// 软件 logo：与主窗口标题栏（dashboard/TitleBar.tsx）、dashboard.html 的窗口
// 图标同源，Vite 打包成带哈希的资源 URL。改版后用在「更多」菜单头部
// （28px 圆角方块），面板外壳本身不再放品牌区
import logo from "./assets/logo.png";

/** GitHub 仓库地址：托盘工具栏 GitHub 按钮用系统浏览器打开（openUrl
 *  失败时退化为 window.open，参照 UpdaterCard 的 DOWNLOAD_PAGE） */
const GITHUB_REPO = "https://github.com/codez-yydd/AgentHUD";

/* ===== 底栏 / 「更多」菜单图标（24 视口、currentColor 描边，与主窗口图标集同款；
        面板窄窗内不再用 emoji 字符，避免不同系统渲染成彩色方块） ===== */
const ICON_REFRESH = (
  <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
    <path d="M20.5 11.5a8.5 8.5 0 1 0-2.6 6.1" />
    <path d="M20.5 4.5v6.2h-6.2" />
  </svg>
);

const ICON_MORE = (
  <svg viewBox="0 0 24 24" fill="currentColor" aria-hidden>
    <circle cx="5" cy="12" r="1.7" />
    <circle cx="12" cy="12" r="1.7" />
    <circle cx="19" cy="12" r="1.7" />
  </svg>
);

const ICON_MONITOR = (
  <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
    <rect x="2" y="3" width="20" height="14" rx="2.5" />
    <path d="M8.5 21h7" />
    <path d="M12 17v4" />
  </svg>
);

const ICON_SLIDERS = (
  <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
    <path d="M5 4v6M5 14v6M12 4v3M12 11v9M19 4v9M19 17v3" />
    <circle cx="5" cy="12" r="1.6" />
    <circle cx="12" cy="9" r="1.6" />
    <circle cx="19" cy="15" r="1.6" />
  </svg>
);

const ICON_ISLAND = (
  <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
    <rect x="5" y="3" width="14" height="18" rx="4" />
    <path d="M9.5 8h5" />
    <path d="M9.5 12h5" />
    <path d="M9.5 16h2.5" />
  </svg>
);

const ICON_GLOBE = (
  <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
    <circle cx="12" cy="12" r="9" />
    <path d="M3.5 9h17M3.5 15h17" />
    <path d="M12 3c2.4 2.4 3.6 5.4 3.6 9s-1.2 6.6-3.6 9c-2.4-2.4-3.6-5.4-3.6-9S9.6 5.4 12 3Z" />
  </svg>
);

const ICON_GITHUB = (
  <svg viewBox="0 0 24 24" fill="currentColor" aria-hidden>
    <path d="M12 .297c-6.63 0-12 5.373-12 12 0 5.303 3.438 9.8 8.205 11.385.6.113.82-.258.82-.577 0-.285-.01-1.04-.015-2.04-3.338.724-4.042-1.61-4.042-1.61C4.422 18.07 3.633 17.7 3.633 17.7c-1.087-.744.084-.729.084-.729 1.205.084 1.838 1.236 1.838 1.236 1.07 1.835 2.809 1.305 3.495.998.108-.776.417-1.305.76-1.605-2.665-.3-5.466-1.332-5.466-5.93 0-1.31.465-2.38 1.235-3.22-.135-.303-.54-1.523.105-3.176 0 0 1.005-.322 3.3 1.23.96-.267 1.98-.399 3-.405 1.02.006 2.04.138 3 .405 2.28-1.552 3.285-1.23 3.285-1.23.645 1.653.24 2.873.12 3.176.765.84 1.23 1.91 1.23 3.22 0 4.61-2.805 5.625-5.475 5.92.42.36.81 1.096.81 2.22 0 1.606-.015 2.896-.015 3.286 0 .315.21.69.825.57C20.565 22.092 24 17.592 24 12.297c0-6.627-5.373-12-12-12" />
  </svg>
);

const ICON_GEAR = (
  <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
    <circle cx="12" cy="12" r="3.2" />
    <path d="M19.4 15a1.7 1.7 0 0 0 .3 1.9l.1.1a2 2 0 1 1-2.8 2.8l-.1-.1a1.7 1.7 0 0 0-1.9-.3 1.7 1.7 0 0 0-1 1.5V21a2 2 0 1 1-4 0v-.1a1.7 1.7 0 0 0-1.1-1.5 1.7 1.7 0 0 0-1.9.3l-.1.1a2 2 0 1 1-2.8-2.8l.1-.1a1.7 1.7 0 0 0 .3-1.9 1.7 1.7 0 0 0-1.5-1H3a2 2 0 1 1 0-4h.1A1.7 1.7 0 0 0 4.6 9a1.7 1.7 0 0 0-.3-1.9l-.1-.1a2 2 0 1 1 2.8-2.8l.1.1a1.7 1.7 0 0 0 1.9.3H9a1.7 1.7 0 0 0 1-1.5V3a2 2 0 1 1 4 0v.1a1.7 1.7 0 0 0 1 1.5 1.7 1.7 0 0 0 1.9-.3l.1-.1a2 2 0 1 1 2.8 2.8l-.1.1a1.7 1.7 0 0 0-.3 1.9V9a1.7 1.7 0 0 0 1.5 1H21a2 2 0 1 1 0 4h-.1a1.7 1.7 0 0 0-1.5 1Z" />
  </svg>
);

const ICON_PIN = (
  <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
    <path d="M9 3h6l-1 6 4 3v2H6v-2l4-3-1-6Z" />
    <path d="M12 14v7" />
  </svg>
);

const ICON_PLUS = (
  <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.4" strokeLinecap="round" aria-hidden>
    <path d="M12 5v14M5 12h14" />
  </svg>
);

/* 「更多」菜单里的两个新增图标（与上方图标集同一套 24 视口描边风格） */
const ICON_MOON = (
  <svg viewBox="0 0 24 24" fill="currentColor" aria-hidden>
    <path d="M21 12.79A9 9 0 1 1 11.21 3 7 7 0 0 0 21 12.79z" />
  </svg>
);

const ICON_TAG = (
  <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
    <path d="M20.6 13.4 13.4 20.6a2 2 0 0 1-2.8 0L4 14V4h10l6.6 6.6a2 2 0 0 1 0 2.8Z" />
    <circle cx="8.2" cy="8.2" r="1.3" />
  </svg>
);

/** 速度页数据口径偏好 key（默认本机——全部设备依赖同步已启用）。状态与
 *  读写逻辑自 ModelSpeedPanel 原样搬来：口径开关在外壳第二行的 trailing
 *  槽（速度页那一档），状态必须放在外壳 */
const SPEED_SCOPE_KEY = "zbar-speed-scope";

function loadSpeedScope(): SpeedScope {
  try {
    const saved = localStorage.getItem(SPEED_SCOPE_KEY);
    if (saved === "local" || saved === "all") return saved;
  } catch {
    // 存储不可用时使用默认口径（本机）。
  }
  return "local";
}

interface Props {
  currency: Currency;
  pricing: PricingConfig;
  agentVisibility: AgentVisibility;
  /** 凭证驱动 provider 的「已有凭证」状态（provider → bool；App 启动/事件时批量刷新） */
  credentialPresence: Record<string, boolean>;
  onGoSettings: () => void;
}

function loadStatsTab(agentVisibility: AgentVisibility): StatsTab {
  try {
    const saved = localStorage.getItem("zbar-tab");
    if (saved === "summary") return saved;
    if (saved === "projects") return saved;
    // 模型速度面板：本地 tab（无 Agent 偏好控制），直接恢复
    if (saved === "speed") return saved;
    // Agent tab：仅接受**确实存在 tab 按钮**的 id——AGENT_VISIBILITY_OPTIONS 是
    // tab 栏的唯一构造来源（见下方 statTabs）。已下架但为兼容历史数据仍留在
    // AgentId 联合类型 / localStorage 里的键（moonshot、deepseek）不再把面板
    // 恢复到「有 tab 值、无 tab 按钮」的悬挂态（那种情况下内容区只会回落汇总页，
    // 而 tab 栏没有任何高亮项）。按展示偏好恢复，未启用则回汇总。
    if (saved && AGENT_VISIBILITY_OPTIONS.some((o) => o.id === saved)) {
      return agentVisibility[saved as keyof AgentVisibility]
        ? (saved as StatsTab)
        : "summary";
    }
  } catch {
    // 存储不可用时使用默认标签，不阻断统计面板启动。
  }
  return "summary";
}

/**
 * 统计面板 —— 纯展示层。
 *
 * 所有数据（z.ai / Cursor / quota）由全局 DataProvider 统一预加载 + 定时刷新，
 * 此组件仅负责从缓存读取并渲染，不再自己发请求或维护定时器。
 * 数据常驻 Provider，切到其他页面再切回来瞬时恢复，无需重新加载。
 */
export function StatsPanel({
  currency,
  pricing,
  agentVisibility,
  credentialPresence,
  onGoSettings,
}: Props) {
  const cache = useDataCache();
  const { locale, setLocale, t } = useI18n();
  const {
    preset,
    custom,
    trendBucket,
    deviceFilter,
    setPreset,
    setCustom,
    setDeviceFilter,
    stats,
    cost,
    trend,
    error,
    codex,
    codexError,
    claude,
    claudeError,
    cursor,
    cursorError,
    kimi,
    kimiError,
    dsh,
    dshError,
    copilot,
    copilotError,
    gemini,
    geminiError,
    opencode,
    opencodeError,
    minimaxcode,
    minimaxcodeError,
    fxRate,
    syncConfig,
    remoteDevices,
    syncEnabled,
    agentQuotaDeltas,
    lastUpdate,
    refreshing,
    refresh,
  } = cache;

  // 标签：汇总 | Z.ai | Codex | Claude | Cursor（关闭的 Agent 不显示）
  const [tab, setTab] = useState<StatsTab>(() =>
    loadStatsTab(agentVisibility)
  );

  // ===== 「＋添加服务」入口 =====
  // addMenuOpen：服务选择浮层；addProvider：添加目标（非空时弹出该服务的
  // 添加表单）。
  const [addMenuOpen, setAddMenuOpen] = useState(false);
  const [addProvider, setAddProvider] = useState<CredentialAgentId | null>(null);
  // 添加服务表单打开期间面板粘滞：录入时要切到浏览器 / 密码管理器复制凭证，
  // 未置顶的面板一失焦就被隐藏（见 usePanelStickyWhile；卡片内的添加 / 编辑
  // 表单由 CredentialsCard 自行置位）
  usePanelStickyWhile(addProvider != null);
  // 添加服务表单的形态（是否可切换凭证类型 / 哪些类型区分站点）
  const addTraits = addProvider ? credentialFormTraits(addProvider) : undefined;
  const [addBusy, setAddBusy] = useState(false);
  const [addError, setAddError] = useState<string | null>(null);
  // 「＋」按钮 + 浮层的锚容器（点击外部关闭时把按钮一并豁免，
  // 保证再次点击「＋」可正常切换浮层开关）
  const addAnchorRef = useRef<HTMLDivElement | null>(null);

  // 浮层交互：点击外部 / Esc 关闭（浮层挂载时才注册）
  useEffect(() => {
    if (!addMenuOpen) return;
    const onDown = (e: MouseEvent) => {
      if (
        addAnchorRef.current &&
        e.target instanceof Node &&
        !addAnchorRef.current.contains(e.target)
      ) {
        setAddMenuOpen(false);
      }
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") setAddMenuOpen(false);
    };
    document.addEventListener("mousedown", onDown, true);
    window.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("mousedown", onDown, true);
      window.removeEventListener("keydown", onKey);
    };
  }, [addMenuOpen]);

  // 添加表单提交（复用 CredentialsCard 添加路径的联动语义）：保存成功 →
  // 开启 tab 偏好（有凭证自动显示，含 manually-disabled 标记检查）→
  // 广播 presence 重探 → 切到该服务 tab → 关闭表单
  const handleAddSubmit = async (form: {
    label: string;
    secret: string;
    region: string | null;
    kind?: CredentialKind;
  }) => {
    if (!addProvider) return;
    setAddBusy(true);
    setAddError(null);
    const provider = addProvider;
    try {
      // 无区域下拉的服务 region 初始为空串，原样提交会被后端判为非法
      // 区域；空串/纯空白统一提交 null（未选择），对齐 CredentialsCard。
      // kind：kimi 表单内可选（OAuth 令牌/API Key），其余服务用默认映射
      const trimmedRegion = form.region?.trim() ?? "";
      await addProviderCredential(
        provider,
        form.label,
        form.kind ?? CREDENTIAL_AGENT_KIND[provider],
        form.secret,
        trimmedRegion.length > 0 ? trimmedRegion : null
      );
      enableAgentByCredential(provider);
      notifyCredentialsChanged(provider);
      setAddProvider(null);
      setAddError(null);
      setTab(provider);
    } catch (e) {
      setAddError(t("credentials.saveFail", { msg: String(e) }));
    } finally {
      setAddBusy(false);
    }
  };

  // OAuth 网页登录流程（目前仅 kimi 提供）：与手动添加成功后的联动语义
  // 一致——开启 tab 偏好 + 广播 presence/额度刷新 + 切到该服务 tab。
  const oauthFlow = addProvider === "kimi" ? kimiOAuthFlow : undefined;
  const handleOAuthSuccess = (provider: CredentialAgentId) => {
    enableAgentByCredential(provider);
    notifyCredentialsChanged(provider);
    setAddProvider(null);
    setAddError(null);
    setTab(provider);
  };

  // presence 兜底不能绕过显式关闭标记。只在「偏好未开 + 仍有 presence」
  // 的必要路径按来源读取并缓存，避免渲染时每个 tab 各自访问 localStorage。
  const presenceFallbackBlocked = useMemo<Record<string, boolean>>(() => {
    const blocked: Record<string, boolean> = {};
    for (const option of AGENT_VISIBILITY_OPTIONS) {
      const id = option.id;
      if (!agentVisibility[id] && credentialPresence[id] &&
          isCredentialAgent(id) && !isPurePreferenceAgent(id)) {
        blocked[id] = isAgentManuallyDisabled(id);
      }
    }
    return blocked;
  }, [agentVisibility, credentialPresence]);

  // tab 栏过滤与选中态回落共用同一判定：显式开启 > 显式关闭 >
  // presence 自动发现；纯偏好 agent 仍只由偏好控制。
  const tabAvailable = useCallback((id: StatsTab) => {
    if (id === "summary" || id === "projects" || id === "speed") return true;
    if (agentVisibility[id]) return true;
    return isCredentialAgent(id) && !isPurePreferenceAgent(id) &&
      !!credentialPresence[id] && !presenceFallbackBlocked[id];
  }, [agentVisibility, credentialPresence, presenceFallbackBlocked]);

  useEffect(() => {
    // 「＋添加服务」流程中临时保留目标 tab（添加成功前 visibility/presence
    // 均未就绪；取消添加后无此保留，tab 回落汇总——本来就没有该 tab）。
    if (!tabAvailable(tab) && tab !== addProvider) {
      setTab("summary");
    }
  }, [tab, addProvider, tabAvailable]);

  // 模式 C：「汇总」/「项目」标签走词典（其余是品牌名），语言切换时随 t 重建；
  // 「速度」同为词典标签（模型速度统计面板，本地库数据与 Agent 无关）
  const statTabs = useMemo<
    ReadonlyArray<{ id: StatsTab; label: string; brand?: BrandIconName }>
  >(
    () => [
      { id: "summary", label: t("stats.tab.summary") },
      { id: "projects", label: t("projects.tab") },
      { id: "speed", label: t("stats.tab.speed") },
      ...AGENT_VISIBILITY_OPTIONS.map((agent) => ({
        id: agent.id,
        label: agent.label,
        brand: agent.id as BrandIconName,
      })),
    ],
    [t]
  );

  const visibleTabs = statTabs.filter((item) => tabAvailable(item.id));

  // tab 栏溢出检测：横向可滚动时右缘渐隐（暗示还有更多 tab，可拖动查看）
  const tabScrollRef = useRef<HTMLDivElement | null>(null);
  const [tabOverflow, setTabOverflow] = useState(false);
  useEffect(() => {
    const el = tabScrollRef.current;
    if (!el) return;
    const check = () => setTabOverflow(el.scrollWidth > el.clientWidth + 1);
    check();
    // 容器尺寸变化（窗口缩放 / 字号档位）与 tab 增减都会改变溢出状态
    const observer = new ResizeObserver(check);
    observer.observe(el);
    return () => observer.disconnect();
  }, [visibleTabs.length]);

  // 滚过之后左缘也渐隐（设计稿 .tabs-scroll.scrolled，scrollLeft > 0 判定）：
  // 右缘渐隐提示「后面还有」，左缘渐隐提示「前面还有」——两侧都有时的完整观感
  const [tabScrolled, setTabScrolled] = useState(false);
  useEffect(() => {
    const el = tabScrollRef.current;
    if (!el) return;
    const sync = () => setTabScrolled(el.scrollLeft > 0);
    el.addEventListener("scroll", sync, { passive: true });
    sync();
    return () => el.removeEventListener("scroll", sync);
  }, []);

  // 鼠标滚轮左右滑动 tab 栏（Agent 变多后 tab 经常溢出，滚轮是最顺手的通道）：
  // - 只有确实溢出时才接管，否则完全不动默认行为（不溢出时滚轮该滚页面就滚页面）；
  // - 触控板横向手势（deltaX 为主）直接用；普通鼠标纵向滚轮（deltaY）换算成横向；
  // - 已经滚到两端时把事件还给页面，避免「划到尽头就卡住、页面也滚不动」；
  // - 必须用原生监听：React 的事件委托给 root 挂的是 passive wheel，拦不住
  //   纵向滚动，会出现「tab 在滚、页面同时也在滚」的双滚。
  useEffect(() => {
    const el = tabScrollRef.current;
    if (!el) return;
    const onWheel = (e: WheelEvent) => {
      const max = el.scrollWidth - el.clientWidth;
      if (max <= 1) return;
      // deltaMode：0=像素（Chromium/WebView2 默认）、1=行、2=页
      const unit = e.deltaMode === 1 ? 16 : e.deltaMode === 2 ? el.clientWidth : 1;
      const raw = Math.abs(e.deltaX) > Math.abs(e.deltaY) ? e.deltaX : e.deltaY;
      const delta = raw * unit;
      if (!delta) return;
      const next = Math.min(max, Math.max(0, el.scrollLeft + delta));
      if (next === el.scrollLeft) return;
      el.scrollLeft = next;
      e.preventDefault();
    };
    el.addEventListener("wheel", onWheel, { passive: false });
    return () => el.removeEventListener("wheel", onWheel);
  }, []);

  // 选中 tab 滚动进可视区：来源变多后右侧 tab 藏在渐隐后面，点开后应自动露出
  useEffect(() => {
    const el = tabScrollRef.current;
    if (!el) return;
    const active = el.querySelector<HTMLElement>('[aria-pressed="true"]');
    if (!active) return;
    const box = el.getBoundingClientRect();
    const rect = active.getBoundingClientRect();
    if (rect.left < box.left) {
      el.scrollLeft -= box.left - rect.left + 8;
    } else if (rect.right > box.right) {
      el.scrollLeft += rect.right - box.right + 8;
    }
  }, [tab, visibleTabs.length]);

  // ===== 窗口置顶常驻（仅 Windows）=====
  const isWindows =
    typeof navigator !== "undefined" &&
    /windows/i.test(navigator.userAgent);
  const [pinned, setPinned] = useState(false);

  // ===== HUD 停靠条开关（顶部工具栏图标按钮）=====
  // 状态真相在 Rust（hud-bar.json）：启动拉一次，之后托盘菜单/本按钮/异常
  // 销毁都通过 zbar://hud-bar-state 广播同步，面板不维护第二份开关。
  const [hudEnabled, setHudEnabled] = useState(false);
  const [hudBusy, setHudBusy] = useState(false);
  useEffect(() => {
    let alive = true;
    getHudBarState()
      .then((state) => {
        if (alive) setHudEnabled(state.enabled);
      })
      .catch(() => {
        /* 读取失败按关闭态显示；点击时以命令回执为准 */
      });
    const unlisten = onHudBarState((enabled) => {
      if (alive) setHudEnabled(enabled);
    });
    return () => {
      alive = false;
      void unlisten.then((fn) => fn()).catch(() => {
        /* 窗口卸载/ACL 拒绝：无副作用 */
      });
    };
  }, []);

  const toggleHudBar = useCallback(() => {
    if (hudBusy) return;
    const next = !hudEnabled;
    // 乐观更新：建窗/隐藏需要主线程往返，先让按钮立刻响应；失败回滚
    setHudEnabled(next);
    setHudBusy(true);
    setHudBarEnabled(next)
      .then((actual) => setHudEnabled(actual))
      .catch(() => setHudEnabled(!next))
      .finally(() => setHudBusy(false));
  }, [hudBusy, hudEnabled]);

  // 标题栏「主窗口」图标按钮打开失败的轻提示（建窗失败此前是纯静默：点了
  // 没反应，用户只会以为按钮坏了）。提示胶囊展示在底部信息行（工具条内没有
  // 放文字的位置），2.4s 后自动消失，不新增常驻 UI。
  const [mainOpenFailed, setMainOpenFailed] = useState(false);
  const mainOpenTimerRef = useRef<number | null>(null);
  useEffect(
    () => () => {
      if (mainOpenTimerRef.current != null) {
        window.clearTimeout(mainOpenTimerRef.current);
      }
    },
    []
  );

  // 打开主窗口的统一入口（标题栏图标按钮 + 底部「价格设置」按钮共用）：
  // 可选 page 为 Dashboard 侧栏页 id——合法时 Rust 侧开窗/聚焦后向主窗口
  // 发 zbar://dashboard-navigate 跳页（价格入口传 "pricing" 直达定价页），
  // 缺省只开窗。失败提示复用底部信息行的轻胶囊（2.4s 自动消失）
  const openMainWindowWithToast = useCallback((page?: string) => {
    openMainWindow(page)
      .then(() => {
        // 成功：清掉上一次的失败提示
        if (mainOpenTimerRef.current != null) {
          window.clearTimeout(mainOpenTimerRef.current);
          mainOpenTimerRef.current = null;
        }
        setMainOpenFailed(false);
      })
      .catch(() => {
        setMainOpenFailed(true);
        if (mainOpenTimerRef.current != null) {
          window.clearTimeout(mainOpenTimerRef.current);
        }
        mainOpenTimerRef.current = window.setTimeout(() => {
          mainOpenTimerRef.current = null;
          setMainOpenFailed(false);
        }, 2400);
      });
  }, []);

  useEffect(() => {
    if (!isWindows) return;
    fetchPin()
      .then(setPinned)
      .catch(() => {});
  }, [isWindows]);

  // ===== 后台下载完成后，在面板头部显示版本入口 =====
  const [readyVersion, setReadyVersion] = useState(() => {
    try {
      return localStorage.getItem(UPDATE_READY_KEY);
    } catch {
      return null;
    }
  });
  useEffect(() => {
    const sync = () => {
      try {
        setReadyVersion(localStorage.getItem(UPDATE_READY_KEY));
      } catch {
        /* 忽略存储异常 */
      }
    };
    window.addEventListener(UPDATE_READY_EVENT, sync);
    return () => window.removeEventListener(UPDATE_READY_EVENT, sync);
  }, []);

  // ===== 「更多」菜单的「深色外观」开关 =====
  // 行为与 layout.tsx 的 ThemeToggle 完全一致（toggleTheme：切 .dark + 持久化
  // 主题与来源偏好 + 广播外观变更事件，HUD 等窗口跟着变）。按钮侧同步：
  // 其它窗口 / 系统主题变化后会广播 zbar://appearance-changed，这里重读
  // 偏好刷新开关显示（只读不写、不广播；监听失败静默保持挂载值）
  const [theme, setTheme] = useState<Theme>(() => loadTheme());
  useEffect(() => {
    let dispose: (() => void) | undefined;
    let cancelled = false;
    listen(APPEARANCE_CHANGED_EVENT, () => setTheme(loadTheme()))
      .then((unlisten) => {
        if (cancelled) unlisten();
        else dispose = unlisten;
      })
      .catch(() => {
        /* 静默：保持挂载时读取的主题 */
      });
    return () => {
      cancelled = true;
      dispose?.();
    };
  }, []);

  // ===== 「更多」菜单头部的版本号 =====
  // getVersion 异步取，失败显示「—」（主窗口 AboutPage 同口径）
  const [appVersion, setAppVersion] = useState("");
  useEffect(() => {
    getVersion()
      .then(setAppVersion)
      .catch(() => setAppVersion(""));
  }, []);

  // 记忆当前标签（localStorage 异常静默，对齐 cache.ts：记忆仅锦上添花，不影响主流程）
  useEffect(() => {
    try {
      localStorage.setItem("zbar-tab", tab);
    } catch {
      /* 忽略：QuotaExceededError、隐私模式等 */
    }
  }, [tab]);

  // 速度面板重查令牌：全局 ↻ 刷新时递增，驱动 ModelSpeedPanel 重新查询。
  // 速度面板是本地库即席查询，不在 DataCache 缓存体系内，cache.refresh()
  // 触及不到，需独立令牌联动（面板 useEffect 消费该 prop）
  const [speedRefresh, setSpeedRefresh] = useState(0);

  // 速度页数据口径（本机 / 全部）：偏好持久化（原 ModelSpeedPanel 逻辑
  // 原样搬来；存储异常静默，不影响主流程）
  const [speedScope, setSpeedScope] = useState<SpeedScope>(loadSpeedScope);
  useEffect(() => {
    try {
      localStorage.setItem(SPEED_SCOPE_KEY, speedScope);
    } catch {
      /* ignore storage errors */
    }
  }, [speedScope]);

  // 简洁用量卡的时间范围文案：与顶部 RangePicker 同一 preset / custom 状态
  const summaryRangeLabel =
    preset === "custom"
      ? `${custom.from} → ${custom.to}`
      : t(
          preset === "today"
            ? "range.today"
            : preset === "1d"
              ? "range.24h"
              : preset === "7d"
                ? "range.7d"
                : "range.30d"
        );

  // 完整导出图片头部的设备筛选文案（与顶部设备下拉同一状态）
  const summaryDeviceLabel =
    deviceFilter === "all"
      ? t("stats.deviceAll")
      : deviceFilter === "local"
        ? syncConfig?.device_name
          ? t("stats.deviceLocalName", { name: syncConfig.device_name })
          : t("stats.deviceLocal")
        : (() => {
            const device = selectableRemoteDevices(
              remoteDevices,
              syncConfig?.device_id
            ).find((d) => d.device_id === deviceFilter);
            return device
              ? t("common.deviceOption", {
                  name: device.device_name,
                  id: device.device_id.slice(0, 6),
                })
              : t("stats.deviceAll");
          })();

  // ===== 底栏「更多」菜单 =====
  // 窄窗放不下的入口（报表 / 同步 / 主窗口 / 皮肤 / 设置）与语言、深色
  // 外观、灵动岛开关收在这一层，底栏右侧只留 刷新 · 时间 · 更多。
  const [moreOpen, setMoreOpen] = useState(false);
  const moreAnchorRef = useRef<HTMLDivElement | null>(null);
  useEffect(() => {
    if (!moreOpen) return;
    const onDown = (e: MouseEvent) => {
      if (
        moreAnchorRef.current &&
        e.target instanceof Node &&
        !moreAnchorRef.current.contains(e.target)
      ) {
        setMoreOpen(false);
      }
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") setMoreOpen(false);
    };
    document.addEventListener("mousedown", onDown, true);
    window.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("mousedown", onDown, true);
      window.removeEventListener("keydown", onKey);
    };
  }, [moreOpen]);
  /** 菜单项点击：先收起菜单再执行（避免动作弹窗与菜单叠在一起） */
  const menuAction = (fn: () => void) => () => {
    setMoreOpen(false);
    fn();
  };

  // 上次成功刷新的完整时刻文案（底栏时间与同步状态的悬浮提示共用）
  const updatedText = lastUpdate
    ? t("dashboard.overview.lastUpdated", {
        time: new Date(lastUpdate).toLocaleTimeString(dateLocale(locale), {
          hour: "2-digit",
          minute: "2-digit",
        }),
      })
    : t("common.loading");
  // 底栏时间只显示 HH:mm，完整时刻放进 title / aria-label
  const timeShort = lastUpdate
    ? new Date(lastUpdate).toLocaleTimeString(dateLocale(locale), {
        hour: "2-digit",
        minute: "2-digit",
      })
    : t("common.loading");

  // 设备筛选选项：紧凑胶囊的 options 与 title 共用一份，避免两处拼装
  const deviceOptions = [
    { value: "all", label: t("stats.deviceAll") },
    {
      value: "local",
      label: syncConfig?.device_name
        ? t("stats.deviceLocalName", { name: syncConfig.device_name })
        : t("stats.deviceLocal"),
    },
    // 过滤口径见 selectableRemoteDevices：排除本机 + 零记录设备
    ...selectableRemoteDevices(remoteDevices, syncConfig?.device_id).map((d) => ({
      value: d.device_id,
      label: t("common.deviceOption", {
        name: d.device_name,
        id: d.device_id.slice(0, 6),
      }),
    })),
  ];

  // 底栏左侧状态：未开同步 = 只读本机库；开了则标出本机 + 命中数据的远端设备数
  const syncedDevices =
    1 + selectableRemoteDevices(remoteDevices, syncConfig?.device_id).length;

  return (
    // relative：承载「＋添加服务」的添加凭证全卡弹层与「更多」菜单 / 遮罩
    // （absolute 定位以最近定位祖先为界，即面板根部）
    <div className="relative flex flex-col h-full">
      {/* 第一行：标签行 = 横向滚动区 + 右侧固定「＋添加服务」。改版后外壳
          没有独立头部，这一行同时是 Windows 无边框窗口的拖动区（原头部
          逻辑原样挪来，按钮 / 链接 / 输入框豁免） */}
      <div
        className="p-tabs"
        onMouseDown={
          isWindows
            ? (e) => {
                if (!(e.target as HTMLElement).closest("button, a, input")) {
                  getCurrentWindow().startDragging();
                }
              }
            : undefined
        }
      >
        <div
          ref={tabScrollRef}
          className={`p-tabs__scroll ${tabOverflow ? "p-tabs--fade" : ""} ${
            tabScrolled ? "p-tabs--scrolled" : ""
          }`}
          aria-label={t("stats.sourcesAria")}
        >
          {visibleTabs.map((item, i) => (
            <Fragment key={item.id}>
              {/* 固定标签（汇总 / 项目 / 速度）与来源标签之间一条竖线；
                  没有来源标签时 index 3 不存在，自然不画 */}
              {i === 3 && <span className="p-tabs__cut" aria-hidden />}
              <button
                onClick={() => setTab(item.id)}
                type="button"
                aria-pressed={tab === item.id}
                className="p-tab"
              >
                {item.brand && (
                  <BrandTile
                    brand={item.brand}
                    color={AGENT_COLOR[item.id as keyof typeof AGENT_COLOR]}
                    size={16}
                  />
                )}
                <span>{item.label}</span>
              </button>
            </Fragment>
          ))}
        </div>
        <div ref={addAnchorRef} className="relative shrink-0">
          <button
            type="button"
            onClick={() => setAddMenuOpen((v) => !v)}
            title={t("credentials.addService")}
            aria-label={t("credentials.addService")}
            aria-expanded={addMenuOpen}
            className="p-tab-add"
          >
            {ICON_PLUS}
          </button>
          {addMenuOpen && (
            <AddServiceMenu
              onPick={(p) => {
                setAddMenuOpen(false);
                setAddError(null);
                setAddProvider(p);
              }}
            />
          )}
        </div>
      </div>

      {/* 外壳第二行：时间范围 + 行尾控件。速度页也用同一套时间范围
          （本机 / 全部口径开关进 trailing 槽，状态见 speedScope）；其它
          页面是设备筛选。data-locale 给 CSS 识别英文界面用（英文分段
          文案更长，窄窗要提前折行，见 index.css）；data-scope 标记当前
          挂的是口径开关（比设备胶囊宽，窄窗 / 英文的折行阈值单独收紧） */}
      <div
        className="p-toolbar"
        data-locale={locale}
        data-scope={tab === "speed" ? "1" : undefined}
      >
        <RangePicker
          preset={preset}
          custom={custom}
          onChange={(p, c) => {
            setPreset(p);
            setCustom(c);
          }}
          trailing={
            tab === "speed" ? (
              // 速度页口径开关（小分段 本机 | 全部）：偏好见 speedScope
              <SpeedScopeToggle scope={speedScope} onChange={setSpeedScope} />
            ) : syncEnabled ? (
              // 紧凑设备筛选胶囊：宽度按内容自适应（最小 62px、上限为
              // 本行剩余宽度、文字单行省略），观感见 index.css 的
              // .p-toolbar .p-device 作用域
              <DropdownMenu
                compact
                className="p-device"
                align="end"
                title={`${t("stats.deviceFilter")}：${summaryDeviceLabel}`}
                ariaLabel={t("stats.deviceFilter")}
                options={deviceOptions}
                value={deviceFilter}
                onChange={setDeviceFilter}
              />
            ) : undefined
          }
        />
      </div>
      {/* 标签内容（zai：额度卡与统计内容同处一个滚动流，额度卡不再固定置顶
          挤压统计区高度，向下滚动时随内容滚出视野。
          额度采样由 DataProvider 全局定时器负责，与组件挂载无关。 */}
      {tab === "zai" ? (
        <div className="panel-body">
          <QuotaPanel />
          {error && (
            <div className="mb-2 px-2.5 py-1.5 rounded-lg bg-red-500/15 text-red-700 text-xs">
              {error}
            </div>
          )}
          <ZaiStatsContent
            stats={stats}
            cost={cost}
            trend={trend}
            pricing={pricing}
            currency={currency}
            trendBucket={trendBucket}
          />
          {/* Z.ai 页底部的手动 API Key 管理区（对齐 kimi/dsh 口径）：
              没有使用 ZCode 客户端的用户也能填智谱 BigModel / 国际站 z.ai
              的开放平台 Key 查 Coding Plan 额度。额度卡已全部由页顶
              QuotaPanel 统一渲染（本地登录账号 + 手动凭证混排，不再在两处
              重复），本区只承担凭证管理，故不传 renderQuotaCards。 */}
          <ProviderAccountsSection
            provider="zai"
            titleKey="stats.zaiOtherAccounts"
            kind="apiKey"
            guideKey="credentials.guide.zai"
            brand="zai"
            regionOptions={[
              { value: "cn", label: t("credentials.regionCn") },
              { value: "global", label: t("credentials.regionGlobal") },
            ]}
            optional
            dualHintKey="credentials.localEmptyHintDualZai"
            accent={AGENT_COLOR.zai}
          />
        </div>
      ) : tab === "codex" ? (
        <CodexPanel
          snapshot={codex}
          loading={!codex && !codexError}
          error={codexError}
          currency={currency}
          fxRate={fxRate}
          trendBucket={trendBucket}
          pricing={pricing}
          agentQuotaDelta={agentQuotaDeltas.codex?.weekly}
          thirtyDayDelta={agentQuotaDeltas.codex?.codex_30d}
        />
      ) : tab === "claude" ? (
        <ClaudePanel
          snapshot={claude}
          loading={!claude && !claudeError}
          error={claudeError}
          currency={currency}
          fxRate={fxRate}
          trendBucket={trendBucket}
          pricing={pricing}
          agentQuotaDelta={agentQuotaDeltas.claude?.weekly}
        />
      ) : tab === "cursor" ? (
        <CursorPanel
          snapshot={cursor}
          loading={!cursor && !cursorError}
          error={cursorError}
          currency={currency}
          fxRate={fxRate}
          autoQuotaDelta={agentQuotaDeltas.cursor?.cursor_auto}
          apiQuotaDelta={agentQuotaDeltas.cursor?.cursor_api}
          totalQuotaDelta={agentQuotaDeltas.cursor?.cursor_total}
          weeklyQuotaDelta={agentQuotaDeltas.cursor?.weekly}
        />
      ) : tab === "kimi" ? (
        <KimiPanel
          snapshot={kimi}
          loading={!kimi && !kimiError}
          error={kimiError}
          currency={currency}
          fxRate={fxRate}
          trendBucket={trendBucket}
          pricing={pricing}
          agentQuotaDelta={agentQuotaDeltas.kimi?.weekly}
          monthlyDelta={agentQuotaDeltas.kimi?.monthly}
        />
      ) : tab === "copilot" ? (
        <AgentUsagePanel
          before={<CopilotQuotaSection />}
          snapshot={copilot?.stats.earliest_ms != null ? { ...copilot, rate_limits: null } : null}
          loading={!copilot && !copilotError}
          error={copilotError}
          currency={currency}
          fxRate={fxRate}
          trendBucket={trendBucket}
          pricing={pricing}
          empty={{
            name: "GitHub Copilot CLI",
            icon: "◈",
            title: t("stats.copilotEmpty"),
            hint: t("stats.copilotHint"),
          }}
          cacheRateMode="included"
        />
      ) : tab === "gemini" ? (
        <AgentUsagePanel
          before={<ProviderQuotaSection provider="gemini" title={t("stats.geminiQuota")} />}
          snapshot={gemini?.stats.earliest_ms != null ? { ...gemini, rate_limits: null } : null}
          loading={!gemini && !geminiError}
          error={geminiError}
          currency={currency}
          fxRate={fxRate}
          trendBucket={trendBucket}
          pricing={pricing}
          empty={{
            name: "Gemini CLI",
            icon: "✦",
            title: t("stats.geminiEmpty"),
            hint: t("stats.geminiHint"),
          }}
          cacheRateMode="included"
        />
      ) : tab === "dsh" ? (
        // DSH（DeepSeek Harness）：用量为纯本地采集（快照无 rate_limits，额度块
        // 自动不渲染）；面板底部另有「DeepSeek 平台余额」区（ProviderAccountsSection，
        // provider id 为 deepseek，手动 API Key → /user/balance）
        <DshPanel
          snapshot={dsh}
          loading={!dsh && !dshError}
          error={dshError}
          currency={currency}
          fxRate={fxRate}
          trendBucket={trendBucket}
          pricing={pricing}
        />
      ) : tab === "opencodego" ? (
        // OpenCode：本地采集型用量面板（本地 opencode.db 导入库）+ 顶部 Go
        // 套餐额度卡（providerQuota["opencodego"]）。agentId 仍是 opencodego，
        // 故必须在 isCredentialAgent 分支之前摘出来——否则会落到
        // GenericQuotaPanel 只剩额度、看不到本地用量统计
        <OpencodePanel
          snapshot={opencode}
          loading={!opencode && !opencodeError}
          error={opencodeError}
          currency={currency}
          fxRate={fxRate}
          trendBucket={trendBucket}
          pricing={pricing}
        />
      ) : tab === "minimax" ? (
        // MiniMax Code：本地采集型用量面板（本地 ~/.minimax 库）+ 顶部套餐
        // 额度卡（providerQuota["minimax"]，仍由已存的 sk-cp- Key 查询）。
        // agentId 仍是 minimax，故必须在 isCredentialAgent 分支之前摘出来
        // ——否则会落到 GenericQuotaPanel 只剩额度、看不到本地用量统计
        <MinimaxPanel
          snapshot={minimaxcode}
          loading={!minimaxcode && !minimaxcodeError}
          error={minimaxcodeError}
          currency={currency}
          fxRate={fxRate}
          trendBucket={trendBucket}
          pricing={pricing}
        />
      ) : isCredentialAgent(tab) ? (
        // 凭证驱动的新 provider：通用额度面板（凭证卡 + 配额卡；配额数据
        // 由面板经 DataCache 的 providerQuota 缓存自取，未接入的 provider
        // entries 为空，仅显示凭证管理与接入提示）
        <GenericQuotaPanel
          provider={tab}
          title={
            AGENT_VISIBILITY_OPTIONS.find((o) => o.id === tab)?.label ?? tab
          }
          // Qoder 区分国际站（qoder.com）与中国站（qoder.com.cn），
          // Cookie 归属站点必须与 region 一致，录入时显式可选；
          // 阿里 Coding Plan / Token Plan、MiniMax / Moonshot 同为
          // 国内/国际双站（选项配置见 regionOptionsFor，与「＋添加服务」
          // 表单共用同一份；后端 host_for_region 按 region 选查询主机）
          regionOptions={regionOptionsFor(tab, t)}
        />
      ) : tab === "projects" ? (
        <ProjectsPanel
          preset={preset}
          custom={custom}
          currency={currency}
          fxRate={fxRate}
        />
      ) : tab === "speed" ? (
        // 模型速度统计：本地库即席查询（与 Agent 面板的 DataProvider 流
        // 独立），时间范围用外壳共享的 preset / custom，口径开关的状态
        // 也在外壳；refreshToken 驱动全局 ↻ 联动重查
        <ModelSpeedPanel
          refreshToken={speedRefresh}
          preset={preset}
          custom={custom}
          scope={speedScope}
        />
      ) : (
        <SummaryTab
          stats={stats}
          cost={cost}
          trend={trend}
          codex={codex}
          claude={claude}
          cursor={cursor}
          kimi={kimi}
          copilot={copilot}
          gemini={gemini}
          dsh={dsh}
          opencode={opencode}
          minimaxcode={minimaxcode}
          currency={currency}
          bucket={trendBucket}
          fxRate={fxRate}
          pricing={pricing}
          agentVisibility={agentVisibility}
          rangeLabel={summaryRangeLabel}
          deviceLabel={summaryDeviceLabel}
        />
      )}

      {/* 底栏：左侧 = 打开失败的轻提示 / 更新胶囊 / 同步状态（三者互斥，
          只占一个元素位；失败提示优先——新版本胶囊会把它盖住，点了没任何
          反馈）；右侧 = 刷新 · 时间 · 「更多」。原来的两个文字入口「调整
          显示 / 价格设置」挪进「更多」菜单 */}
      <div className="panel-foot" data-locale={locale}>
        {mainOpenFailed ? (
          // 打开主窗口失败的红色小胶囊：顶替左侧位，不挤右侧按钮
          //（2.4s 自动消失，见 openMainWindowWithToast；消失后更新胶囊回来）
          <span className="panel-foot__fail">
            {t("dashboard.openMainWindowFailed")}
          </span>
        ) : readyVersion ? (
          <button
            type="button"
            className="panel-foot__update"
            onClick={() => openMainWindowWithToast("about")}
            title={t("settings.updateReady", { v: readyVersion })}
          >
            {t("stats.newVersionShort", { v: `v${readyVersion}` })}
          </button>
        ) : (
          <span
            className={`panel-foot__live ${
              syncEnabled ? "" : "panel-foot__live--local"
            }`}
            title={updatedText}
          >
            <i aria-hidden />
            {/* 整句 / 短句两个 span 并存，由底栏的容器查询规则决定显示
                哪个（英文窄窗、特大字号档放不下整句，见 index.css 底栏一节） */}
            {syncEnabled ? (
              <>
                <span className="panel-foot__livefull">
                  {t("stats.footSynced", { count: syncedDevices })}
                </span>
                <span className="panel-foot__liveshort">
                  {t("stats.footSyncedShort")}
                </span>
              </>
            ) : (
              <span>{t("stats.footLocal")}</span>
            )}
          </span>
        )}
        <span className="panel-foot__acts">
          <button
            onClick={() => {
              refresh();
              setSpeedRefresh((v) => v + 1);
            }}
            disabled={refreshing}
            className={`panel-foot__refresh ${refreshing ? "is-busy" : ""}`}
            title={t("common.refresh")}
            aria-label={t("common.refresh")}
          >
            {ICON_REFRESH}
          </button>
          <span
            className="panel-foot__time"
            title={updatedText}
            aria-label={updatedText}
          >
            {timeShort}
          </span>
          {/* 「更多」按钮 + 弹层锚点。锚点不再定位（菜单 / 遮罩 absolute
              到面板根部：菜单贴右下角、遮罩盖全面板），但外部点击豁免、
              Esc 关闭仍以它为界——菜单里的点击不算「点外面」 */}
          <div ref={moreAnchorRef}>
            <button
              onClick={() => setMoreOpen((v) => !v)}
              className={`p-icon ${moreOpen ? "is-on" : ""}`}
              title={t("stats.more")}
              aria-label={t("stats.more")}
              aria-haspopup="menu"
              aria-expanded={moreOpen}
            >
              {ICON_MORE}
              {readyVersion && <span className="p-icon__dot" />}
            </button>
            {moreOpen && (
              <>
                {/* 淡遮罩盖住整个面板（面板内容仍可见，不整块压暗）。
                    遮罩虽然渲染在锚点容器里，但自身点击直接关闭菜单，
                    不能依赖外部点击豁免（遮罩盖住面板，豁免会把它当成
                    「里面」导致菜单关不掉）。用 click 而不是 mousedown：
                    按下-抬起-点击都落在遮罩上，不透传给底下的标签页或卡片 */}
                <div
                  className="p-menu__scrim"
                  aria-hidden
                  onClick={() => setMoreOpen(false)}
                />
                <div className="p-menu" role="menu" aria-label={t("stats.more")}>
                  <div className="p-menu__head">
                    <img
                      className="p-menu__logo"
                      src={logo}
                      alt=""
                      aria-hidden
                      draggable={false}
                    />
                    <div className="p-menu__id">
                      <b>AgentHUD</b>
                      {/* 有新版本时这一行用强调色给出去处提示 */}
                      <span className={readyVersion ? "is-new" : ""}>
                        {readyVersion
                          ? t("stats.updateReadyShort", { v: `v${readyVersion}` })
                          : t("stats.appVersion", {
                              v: appVersion ? `v${appVersion}` : "—",
                            })}
                      </span>
                    </div>
                  </div>
                  <div className="p-menu__sep" />
                  <button
                    type="button"
                    role="menuitem"
                    className="p-menu__item"
                    onClick={menuAction(() => openMainWindowWithToast())}
                  >
                    <span className="p-menu__icon">{ICON_MONITOR}</span>
                    {t("dashboard.openMainWindow")}
                  </button>
                  {/* 「调整显示」只在汇总页有意义：其他 tab 的卡片注册表不同 */}
                  {tab === "summary" && (
                    <button
                      type="button"
                      role="menuitem"
                      className="p-menu__item"
                      onClick={menuAction(requestLayoutEdit)}
                    >
                      <span className="p-menu__icon">{ICON_SLIDERS}</span>
                      {t("customize.entry")}
                    </button>
                  )}
                  <button
                    type="button"
                    role="menuitem"
                    className="p-menu__item"
                    onClick={menuAction(() => openMainWindowWithToast("pricing"))}
                    title={t("stats.priceSettingsHint")}
                    aria-label={t("stats.priceSettingsHint")}
                  >
                    <span className="p-menu__icon">{ICON_TAG}</span>
                    {t("stats.priceSettings")}
                  </button>
                  <div className="p-menu__sep" />
                  <button
                    type="button"
                    role="menuitemcheckbox"
                    aria-checked={hudEnabled}
                    className="p-menu__item"
                    onClick={() => toggleHudBar()}
                    disabled={hudBusy}
                  >
                    <span className="p-menu__icon">{ICON_ISLAND}</span>
                    {t("stats.hudBar")}
                    <span
                      className="p-switch"
                      data-on={hudEnabled ? "true" : "false"}
                      aria-hidden
                    />
                  </button>
                  {/* 深色外观开关取代原头部的主题图标按钮：行为与
                      layout.tsx 的 ThemeToggle 一致（见上方 theme 状态） */}
                  <button
                    type="button"
                    role="menuitemcheckbox"
                    aria-checked={theme === "dark"}
                    className="p-menu__item"
                    onClick={() => setTheme((cur) => toggleTheme(cur))}
                  >
                    <span className="p-menu__icon">{ICON_MOON}</span>
                    {t("stats.menuDark")}
                    <span
                      className="p-switch"
                      data-on={theme === "dark" ? "true" : "false"}
                      aria-hidden
                    />
                  </button>
                  {isWindows && (
                    <button
                      type="button"
                      role="menuitemcheckbox"
                      aria-checked={pinned}
                      className="p-menu__item"
                      onClick={() => {
                        const next = !pinned;
                        setPinned(next);
                        setPin(next).catch(() => setPinned(!next));
                      }}
                    >
                      <span className="p-menu__icon">{ICON_PIN}</span>
                      {pinned ? t("stats.unpin") : t("stats.pin")}
                      <span
                        className="p-switch"
                        data-on={pinned ? "true" : "false"}
                        aria-hidden
                      />
                    </button>
                  )}
                  <div className="p-menu__sep" />
                  <button
                    type="button"
                    role="menuitem"
                    className="p-menu__item"
                    onClick={menuAction(() => setLocale(locale === "zh" ? "en" : "zh"))}
                  >
                    <span className="p-menu__icon">{ICON_GLOBE}</span>
                    {locale === "zh" ? "English" : "中文"}
                  </button>
                  <button
                    type="button"
                    role="menuitem"
                    className="p-menu__item"
                    onClick={menuAction(() =>
                      openUrl(GITHUB_REPO).catch(() => window.open(GITHUB_REPO, "_blank"))
                    )}
                  >
                    <span className="p-menu__icon">{ICON_GITHUB}</span>
                    {t("stats.github")}
                  </button>
                  <button
                    type="button"
                    role="menuitem"
                    className="p-menu__item"
                    onClick={menuAction(onGoSettings)}
                  >
                    <span className="p-menu__icon">
                      {ICON_GEAR}
                      {readyVersion && <span className="p-icon__dot" />}
                    </span>
                    {t("stats.settings")}
                  </button>
                </div>
              </>
            )}
          </div>
        </span>
      </div>

      {/* 「＋添加服务」→ 该服务的添加凭证弹层（复用 CredentialsCard 表单，
          覆盖整个面板；添加成功后 tab 自动出现并切换，见 handleAddSubmit） */}
      {addProvider && (
        <CredentialFormDialog
          kind={CREDENTIAL_AGENT_KIND[addProvider]}
          editing={null}
          regionOptions={regionOptionsFor(addProvider, t)}
          // 类型可选的表单（kimi：OAuth 令牌 / API Key；mimo：Cookie / API Key）
          kindSelectable={addTraits?.kindSelectable ?? false}
          kindOptions={addTraits?.kindOptions}
          regionKinds={addTraits?.regionKinds}
          oauth={oauthFlow}
          onOAuthSuccess={() => handleOAuthSuccess(addProvider)}
          busy={addBusy}
          error={addError}
          titleText={`${
            AGENT_VISIBILITY_OPTIONS.find((o) => o.id === addProvider)?.label ??
            addProvider
          } · ${t("credentials.add")}`}
          onCancel={() => {
            setAddProvider(null);
            setAddError(null);
          }}
          onSubmit={handleAddSubmit}
        />
      )}
    </div>
  );
}
