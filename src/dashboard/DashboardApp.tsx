import { subscribeSyncConfigInvalidated } from "./syncConfig";
/**
 * 主窗口（Dashboard）应用壳：平台差异由 db-shell--mac / db-shell--win
 * 修饰类表达（仅挂载当前平台的窗口控制）——
 * - macOS：无通栏标题栏，侧栏从窗口顶边通到底边，顶部是红绿灯行 + 品牌行
 *   （SidebarShellTop，兼作窗口拖拽区）；
 * - Windows / Linux：顶部自绘标题栏（品牌标识 + 窗口控制，替代
 *   decorations: false 后的系统标题栏）+ 其下的左侧固定侧栏（导航 + 底部
 *   语言/主题快捷切换）+ 右侧主区。
 *
 * 视图切换用组件内 state（对齐面板 App.tsx 的 view 模式，不引路由库）：
 * 用量总览 / 请求日志 / 会话 / 模型速度 / 周额度对比 / 额度驾驶舱 / 用量报告 /
 * 同步与设备 / 凭证与账号 / 价格设置 / Agent 与 Skill / 皮肤中心 / 设置 /
 * 关于 十四个页面各自独立取数渲染。
 */
import { Suspense, useEffect, useMemo, useRef, useState } from "react";
import { useFirstShow } from "../useFirstShow";
import type { ComponentType, FunctionComponent } from "react";
import type { MouseEvent as ReactMouseEvent } from "react";
import { takePendingDashboardPage } from "../api";
import type { TaskReminder } from "../types";
import { isTaskReminder } from "./sessions/taskTimeline";
import { listen } from "@tauri-apps/api/event";
import { LanguageToggle, ThemeToggle } from "../layout";
import { APPEARANCE_CHANGED_EVENT, loadTheme, type Theme } from "../appearance";
import { loadLocale } from "../i18n/locale";
import { useI18n, type MessageKey } from "../i18n";
import type { IconProps } from "./icons";
import {
  AboutIcon,
  AccountsIcon,
  AssetsIcon,
  CompareIcon,
  LogsIcon,
  OverviewIcon,
  PricingIcon,
  QuotaIcon,
  ReportIcon,
  SessionsIcon,
  SettingsIcon,
  SkinIcon,
  SpeedIcon,
  SyncIcon,
} from "./icons";
import { TitleBar } from "./TitleBar";
import type { CommandPaletteItem } from "./CommandPalette";
import {
  IS_MAC,
  useMaximized,
  useTauriWindow,
  useWindowDrag,
  useWindowFocused,
} from "./useWindowChrome";
import { CloseIcon, MaximizeIcon, MinimizeIcon, RestoreIcon } from "./icons";
// 软件 logo：与 TitleBar / dashboard.html 的窗口图标同源
import logo from "../assets/logo.png";
import { useRemoteUpdateState } from "./settings/remoteUpdate";
import { useAgentVisibilitySync } from "./agentVisibilitySync";
import { useTableScrollFade } from "./useTableScrollFade";

// Route imports can finish well before React reveals a suspended tree.
// Publish the component as soon as it arrives. Keep modules, never mounted pages.
function dashboardPage<P extends object>(load: () => Promise<FunctionComponent<P>>, overlay = false) {
  let ready: FunctionComponent<P> | undefined;
  let pending: Promise<FunctionComponent<P>> | undefined;
  const preload = () => pending ??= load().then(component => {
    ready = component;
    return component;
  }).catch(error => {
    pending = undefined;
    throw error;
  });
  function DashboardPage(props: P) {
    const { t } = useI18n();
    const [Page, setPage] = useState(() => ready);
    const [failed, setFailed] = useState(false);
    useEffect(() => {
      if (Page || failed) return;
      let active = true;
      preload().then(component => {
        if (active) setPage(() => component);
      }, () => {
        if (active) setFailed(true);
      });
      return () => { active = false; };
    }, [Page, failed]);
    if (Page) return <Page {...props} />;
    if (overlay && !failed) return null;
    return <div className={overlay ? "db-cmdk" : "db-page"} role="status">
      {failed ? <button type="button" className="db-btn" onClick={() => setFailed(false)}>
        {t("summary.loadFailed")} · {t("dashboard.overview.retry")}
      </button> : t("common.loading")}
    </div>;
  }
  return Object.assign(DashboardPage, { preload });
}

// 预热只加载导航壳。按入口拆分页面，直达日志或设置时也不启动总览查询。
const CommandPalette = dashboardPage(async () => (await import("./CommandPalette")).CommandPalette, true);
const OverviewPage = dashboardPage(async () => (await import("./OverviewPage")).OverviewPage);
const LogsPage = dashboardPage(async () => (await import("./logs/LogsPage")).LogsPage);
const SpeedPage = dashboardPage(async () => (await import("./SpeedPage")).SpeedPage);
const ComparePage = dashboardPage(async () => (await import("./ComparePage")).ComparePage);
const QuotaPage = dashboardPage(async () => (await import("./QuotaPage")).QuotaPage);
const ReportPage = dashboardPage(async () => (await import("./ReportPage")).ReportPage);
const SkinPage = dashboardPage(async () => (await import("./SkinPage")).SkinPage);
const PricingPage = dashboardPage(async () => (await import("./PricingPage")).PricingPage);
const SessionsPage = dashboardPage(async () => (await import("./sessions/SessionsPage")).SessionsPage);
const SyncPage = dashboardPage(async () => (await import("./SyncPage")).SyncPage);
const AccountsPage = dashboardPage(async () => (await import("./AccountsPage")).AccountsPage);
const AgentAssetsPage = dashboardPage(async () => (await import("./AgentAssetsPage")).AgentAssetsPage);
const SettingsPage = dashboardPage(async () => (await import("./SettingsPage")).SettingsPage);
const AboutPage = dashboardPage(async () => (await import("./AboutPage")).AboutPage);

/** 主区视图（新增页面时在此扩展） */
type View =
  | "overview"
  | "logs"
  | "sessions"
  | "speed"
  | "compare"
  | "quota"
  | "report"
  | "sync"
  | "accounts"
  | "pricing"
  | "agents"
  | "skin"
  | "settings"
  | "about";

/** 面板 → 主窗口跳页事件（Rust 侧 open_main_window(page) 在开窗/聚焦后
 *  emit_to 本窗，见 main_window.rs；事件名风格沿 zbar://appearance-changed，
 *  两侧字面量需保持一致）。兼容旧版直接发送的页 id */
const DASHBOARD_NAVIGATE_EVENT = "zbar://dashboard-navigate";

/** 跳页 payload 的合法值（与 View 枚举同源；与 Rust 侧 DASHBOARD_PAGES
 *  白名单字面一致，改动任一侧需同步）。非法值忽略，保持当前页 */
const NAVIGATABLE_VIEWS: readonly string[] = [
  "overview",
  "logs",
  "sessions",
  "tasks",
  "speed",
  "compare",
  "quota",
  "report",
  "sync",
  "accounts",
  "pricing",
  "agents",
  "skin",
  "settings",
  "about",
];

/** 侧栏导航项：顺序即展示顺序；labelKey 同时用作页面标题词典键。
 *  用量报告跟在额度分析组（compare/quota）之后；皮肤中心属个性化功能，
 *  排在 Agent 与 Skill 之后、设置之前 */
const NAV_ITEMS: {
  view: View;
  labelKey: MessageKey;
  Icon: ComponentType<IconProps>;
}[] = [
  { view: "overview", labelKey: "dashboard.overview", Icon: OverviewIcon },
  { view: "logs", labelKey: "dashboard.logs", Icon: LogsIcon },
  { view: "sessions", labelKey: "dashboard.sessions", Icon: SessionsIcon },
  { view: "speed", labelKey: "dashboard.speed", Icon: SpeedIcon },
  { view: "compare", labelKey: "dashboard.compare", Icon: CompareIcon },
  { view: "quota", labelKey: "dashboard.quota", Icon: QuotaIcon },
  { view: "report", labelKey: "dashboard.report", Icon: ReportIcon },
  { view: "sync", labelKey: "dashboard.sync", Icon: SyncIcon },
  { view: "accounts", labelKey: "dashboard.accounts", Icon: AccountsIcon },
  { view: "pricing", labelKey: "dashboard.pricing", Icon: PricingIcon },
  { view: "agents", labelKey: "dashboard.agentAssets", Icon: AssetsIcon },
  { view: "skin", labelKey: "dashboard.skin", Icon: SkinIcon },
  { view: "settings", labelKey: "dashboard.settings", Icon: SettingsIcon },
  { view: "about", labelKey: "dashboard.about", Icon: AboutIcon },
];

/** 导航三组的分隔位置（NAV_ITEMS 下标）：〔用量总览、请求日志、会话、
 *  模型速度〕〔周额度对比、额度驾驶舱、用量报告〕〔同步与设备…关于〕。
 *  分隔项上方留 12px 并画一条内缩发丝线（样式见 db-nav__item--group-start）；
 *  调整 NAV_ITEMS 顺序时同步维护 */
const NAV_GROUP_STARTS: ReadonlySet<number> = new Set([4, 7]);

/**
 * 把主题应用到本窗 <html>（appearance.ts loadTheme 同语义：仅 "dark" 视为
 * 暗色，其余一律亮色）。刻意不调 applyTheme：那是"写入方"语义（会再次
 * 广播外观事件）——本窗在同步流里只是跟随者，直接切类避免"收到广播 →
 * 再广播"的回声（对齐 session-hud-main.ts 的 applyHudTheme 做法）。
 */
function applyDomTheme(theme: Theme): void {
  document.documentElement.classList.toggle("dark", theme === "dark");
}

function DashboardNavigation({ view, onNavigate }: {
  view: View;
  onNavigate: (view: View) => void;
}) {
  const { t } = useI18n();
  const [update] = useRemoteUpdateState();
  const readyVersion = update?.phase === "ready" ? update.readyVersion : null;

  return (
    <nav className="db-nav">
      {NAV_ITEMS.map(({ view: itemView, labelKey, Icon }, index) => {
        const label = t(labelKey);
        const hint = itemView === "about" && readyVersion
          ? t("dashboard.about.updateReady", { v: readyVersion })
          : undefined;
        return (
          <button
            key={itemView}
            type="button"
            onClick={() => onNavigate(itemView)}
            className={`db-nav__item ${
              NAV_GROUP_STARTS.has(index) ? "db-nav__item--group-start" : ""
            } ${view === itemView ? "db-nav__item--active" : ""}`}
            aria-current={view === itemView ? "page" : undefined}
            aria-label={hint ? `${label} · ${hint}` : undefined}
            title={hint}
          >
            <span className="db-nav__icon">
              <Icon className="h-4 w-4" />
            </span>
            {label}
            {hint && <span className="db-nav__update-dot" aria-hidden="true" />}
          </button>
        );
      })}
    </nav>
  );
}

/** 红绿灯符号统一深色（macOS 原生语义：悬停彩色圆点露出深色符号），
 *  8px 左右；最大化 / 还原复用标题栏图标 */
function LightGlyphClose() {
  return <CloseIcon className="h-2 w-2 text-black/55" />;
}

function LightGlyphMinimize() {
  return <MinimizeIcon className="h-2 w-2 text-black/55" />;
}

/**
 * macOS 侧栏顶部：红绿灯行（关闭 / 最小化 / 最大化↔还原）+ 品牌行。
 * 两行合起来是窗口拖拽区（双击空白处切换最大化，行为见 useWindowChrome）；
 * 窗口失焦时三枚圆点变系统灰（db-shell-lights--blur）。Windows / Linux 下不挂载；
 * 非 Tauri 宿主（浏览器直接开 dev server）下按钮禁用、圆点保持彩色。
 */
function SidebarShellTop() {
  const { t } = useI18n();
  const win = useTauriWindow();
  const maximized = useMaximized(win);
  const focused = useWindowFocused(win);
  const { onMouseDown, onMouseUp } = useWindowDrag(win);
  // 红绿灯按钮上吞掉 mousedown：拖拽 / 双击最大化不误触（标题栏同款）
  const swallowMouseDown = (e: ReactMouseEvent<HTMLElement>) => {
    e.stopPropagation();
  };

  return (
    <div
      className="db-shell-top"
      onMouseDown={onMouseDown}
      onMouseUp={onMouseUp}
    >
      <div
        className={`db-shell-lights ${focused ? "" : "db-shell-lights--blur"}`}
      >
        <button
          type="button"
          className="db-shell-light"
          style={{ background: "#ff5f57" }}
          disabled={!win}
          onMouseDown={swallowMouseDown}
          onClick={() => void win?.close()}
          /* 不给原生 title：系统红绿灯悬停不出提示，自绘的也不出
             （文案保留在 aria-label 供读屏） */
          aria-label={t("dashboard.titlebar.close")}
        >
          <LightGlyphClose />
        </button>
        <button
          type="button"
          className="db-shell-light"
          style={{ background: "#febc2e" }}
          disabled={!win}
          onMouseDown={swallowMouseDown}
          onClick={() => void win?.minimize()}
          aria-label={t("dashboard.titlebar.minimize")}
        >
          <LightGlyphMinimize />
        </button>
        <button
          type="button"
          className="db-shell-light"
          style={{ background: "#28c840" }}
          disabled={!win}
          onMouseDown={swallowMouseDown}
          onClick={() => void win?.toggleMaximize()}
          aria-label={
            maximized
              ? t("dashboard.titlebar.restore")
              : t("dashboard.titlebar.maximize")
          }
        >
          {maximized ? (
            <RestoreIcon className="h-2 w-2 text-black/55" />
          ) : (
            <MaximizeIcon className="h-2 w-2 text-black/55" />
          )}
        </button>
      </div>
      {/* 品牌行：logo + AgentHUD（与通栏标题栏同一品牌语义；logo alt 留空，
          品牌名已是可见文本，避免读屏重复播报） */}
      <div className="db-shell-brand">
        <img src={logo} alt="" className="db-shell-brand__logo" draggable={false} />
        <span className="db-shell-brand__name">AgentHUD</span>
      </div>
    </div>
  );
}

export function DashboardApp({ syncPreload }: { syncPreload: Promise<void> }) {
  const [syncReady, setSyncReady] = useState(false);
  useEffect(() => {
    let active = true;
    void syncPreload.then(() => { if (active) setSyncReady(true); });
    return () => { active = false; };
  }, [syncPreload]);
  useEffect(() => subscribeSyncConfigInvalidated(() => {}), []);

  const { locale, setLocale, t } = useI18n();
  // Task reminders deep-link into the Sessions tab, including on cold start.
  const [route, setView] = useState<View | "tasks" | TaskReminder>("overview");
  const navigationRevision = useRef(0);
  const lastNativeRevision = useRef(0);
  const [taskVisit, setTaskVisit] = useState(0);
  const reminder = typeof route === "object" ? route : undefined;
  const view = typeof route === "object" || route === "tasks" ? "sessions" : route;
  const openRoute = (page: unknown) => {
    // A native click can arrive via both the event and the cold-start slot.
    const native = page && typeof page === "object" && "revision" in page && "page" in page ? page : null;
    if (native) page = native.page;
    if (!isTaskReminder(page) && !(typeof page === "string" && NAVIGATABLE_VIEWS.includes(page))) return;
    if (native) {
      const { revision } = native;
      if (typeof revision !== "number" || !Number.isSafeInteger(revision) ||
          revision <= lastNativeRevision.current) return;
      lastNativeRevision.current = revision;
    }
    navigationRevision.current++;
    if (page === "tasks" || typeof page === "object") setTaskVisit(n => n + 1);
    setView(page as View | "tasks" | TaskReminder);
  };
  const shown = useFirstShow();
  const [navigationReady, setNavigationReady] = useState(false);
  // 表格横滚右缘渐隐的开关维护（全程持有，不随页面切换销毁）
  useTableScrollFade();
  // Agent 展示可见性联动（自悬浮窗 App.tsx 迁移）：主窗口在场的全程持有
  // （presence 探测 / 有凭证自动显示 / 远端来源轮询 / Rust 镜像 + 设置页
  // 写路径），不随设置页切换销毁；写入经跨窗事件同步悬浮窗 tab 显隐
  const { agentVisibility, setAgentVisible } = useAgentVisibilitySync();
  // 主题只用于给 ThemeToggle 换 key（见下方）：组件自身状态由 layout.tsx
  // 管理，这里记录"当前应显示的主题"以便外部切换后强制重读
  const [theme, setTheme] = useState<Theme>(() => loadTheme());
  /** 命令面板开关（Ctrl/⌘ + K）：只做页面跳转 */
  const [paletteOpen, setPaletteOpen] = useState(false);

  // 外观同步流：面板切换主题（applyTheme）/ 语言（setLocale）后广播
  // zbar://appearance-changed（无 payload，接收方重读 localStorage 自行
  // 对比；常量与面板共用 appearance.ts 单一来源）。
  //  - 主题：切 .dark（纯 CSS 生效）+ setTheme 更新 key，让 ThemeToggle
  //    重新挂载并重读偏好（它只在挂载时读一次 localStorage，外窗切换后
  //    图标不换 key 会停在上一次的状态）；
  //  - 语言：与当前不同才 setLocale（同值调用也会广播 + 写盘，虽幂等但
  //    无必要；setLocale 内部会同步 <html lang> 并持久化）。
  // 监听失败静默：保持启动时读取的偏好（本窗为长生命周期，监听随窗口
  // 销毁自动清理，卸载时兜底 unlisten）。
  const localeRef = useRef(locale);
  localeRef.current = locale;

  useEffect(() => {
    let dispose: (() => void) | undefined;
    let cancelled = false;
    listen(APPEARANCE_CHANGED_EVENT, () => {
      const nextTheme = loadTheme();
      applyDomTheme(nextTheme);
      setTheme(nextTheme);
      const nextLocale = loadLocale();
      if (nextLocale && nextLocale !== localeRef.current) {
        setLocale(nextLocale);
      }
    })
      .then((unlisten) => {
        // effect 已清理（StrictMode 双挂载 / 快速卸载）时立即退订
        if (cancelled) unlisten();
        else dispose = unlisten;
      })
      .catch(() => {
        /* 静默：保持启动时读取的主题与语言 */
      });
    return () => {
      cancelled = true;
      dispose?.();
    };
  }, [setLocale]);

  // Subscribe before draining the cold-start slot so a click between the two
  // paths is neither lost nor applied twice.
  const [listening, setListening] = useState(false);
  useEffect(() => {
    let dispose: (() => void) | undefined;
    let cancelled = false;
    listen<unknown>(DASHBOARD_NAVIGATE_EVENT, (event) => {
      if (!cancelled) openRoute(event.payload);
    }).then((unlisten) => {
      if (cancelled) unlisten();
      else dispose = unlisten;
    }).catch(() => {}).finally(() => {
      if (!cancelled) setListening(true);
    });
    return () => {
      cancelled = true;
      dispose?.();
    };
  }, []);

  useEffect(() => {
    if (!shown || !listening) return;
    const revision = navigationRevision.current;
    takePendingDashboardPage()
      .then((page) => {
        if (revision === navigationRevision.current) openRoute(page);
      })
      .catch(() => {})
      .finally(() => setNavigationReady(true));
  }, [shown, listening]);

  // Only load the selected page while waiting for its sync identity. Mount after confirmation.
  useEffect(() => {
    if (navigationReady && view === "overview" && !syncReady) {
      void OverviewPage.preload().catch(() => {});
    }
  }, [navigationReady, view, syncReady]);

  // 命令面板快捷键：Ctrl/⌘ + K 开关（面板里再按一次即收起）。必须
  // preventDefault——Chromium 默认把 Ctrl+K 当成地址栏搜索，不拦会让焦点跑掉
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") setPaletteOpen(false);
      if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === "k") {
        event.preventDefault();
        setPaletteOpen((open) => !open);
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, []);

  // 面板条目：导航项 + 「当前页」标记（按当前 view 动态给 hint）
  const paletteItems = useMemo<CommandPaletteItem[]>(
    () => !paletteOpen ? [] :
      NAV_ITEMS.map(({ view: itemView, labelKey, Icon }) => ({
        id: itemView,
        label: t(labelKey),
        hint: itemView === view ? t("dashboard.cmdk.current") : undefined,
        icon: <Icon className="h-4 w-4" />,
      })),
    [t, view, paletteOpen]
  );

  return (
    <div className={`db-shell ${IS_MAC ? "db-shell--mac" : "db-shell--win"}`}>
      {!IS_MAC && <TitleBar />}

      {paletteOpen && <CommandPalette
        open
        onClose={() => setPaletteOpen(false)}
        items={paletteItems}
        onRun={(id) => {
          openRoute(id);
          setPaletteOpen(false);
        }}
      />}
      {/* 标题栏之下的主体行：左侧固定侧栏 + 右侧主区 */}
      <div className="db-body">
        <aside className="db-sidebar">
          {/* macOS 壳顶：红绿灯行 + 品牌行（win 下 CSS 隐藏） */}
          {IS_MAC && <SidebarShellTop />}
          <DashboardNavigation view={view} onNavigate={openRoute} />

          {/* 底部：复用面板的语言/主题快捷切换（只换按钮样式类，读写同一套
              localStorage 偏好与同一广播，行为与面板一致）；ThemeToggle 换
              key 以跟随外窗切换（见上方同步流注释） */}
          <div className="db-sidebar__footer">
            <ThemeToggle key={theme} className="db-icon-btn" />
            {/* 主题 / 语言两组切换之间的竖向发丝线（纯装饰） */}
            <span className="db-sidebar__divider" aria-hidden />
            <LanguageToggle className="db-icon-btn" />
          </div>
        </aside>

        <main className="db-main">
          {navigationReady && (
            <Suspense fallback={<div role="status" className="db-page">{t("common.loading")}</div>}>
              {view === "overview" ? (
                syncReady ? <OverviewPage agentVisibility={agentVisibility} /> :
                  <div className="db-page" role="status">{t("common.loading")}</div>
              ) : view === "logs" ? (
                <LogsPage />
              ) : view === "sessions" ? (
                <SessionsPage
                  key={route === "tasks" || reminder ? taskVisit : "sessions"}
                  initialTab={route === "tasks" || reminder ? "tasks" : "live"}
                  reminder={reminder}
                  onOpenQuota={() => openRoute("quota")}
                />
              ) : view === "speed" ? (
                <SpeedPage />
              ) : view === "compare" ? (
                <ComparePage agentVisibility={agentVisibility} />
              ) : view === "quota" ? (
                <QuotaPage onOpenTask={openRoute} agentVisibility={agentVisibility} />
              ) : view === "report" ? (
                <ReportPage agentVisibility={agentVisibility} />
              ) : view === "sync" ? (
                <SyncPage />
              ) : view === "accounts" ? (
                <AccountsPage />
              ) : view === "pricing" ? (
                <PricingPage />
              ) : view === "agents" ? (
                <AgentAssetsPage />
              ) : view === "skin" ? (
                <SkinPage />
              ) : view === "about" ? (
                <AboutPage />
              ) : (
                <SettingsPage
                  agentVisibility={agentVisibility}
                  onAgentVisibilityChange={setAgentVisible}
                  onOpenAccounts={() => openRoute("accounts")}
                />
              )}
            </Suspense>
          )}
        </main>
      </div>
    </div>
  );
}
