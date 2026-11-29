import type { ReactNode } from "react";
import { useEffect, useState } from "react";
import { listen } from "@tauri-apps/api/event";
import {
  APPEARANCE_CHANGED_EVENT,
  loadTheme,
  toggleTheme as flipTheme,
  type Theme,
} from "./appearance";
import { useI18n } from "./i18n";
import {
  CardFrame,
  type CardBodyContext,
  type CardFrameRef,
} from "./cardFrame";

/* ============================================================
 * 全站统一布局组件 — 所有子页面共用同一套视觉语言
 * ============================================================ */

/** 主题快捷切换（主界面 / 子页面顶栏一键切换亮暗色） */
export function ThemeToggle({
  className = "toolbar-btn",
  accent = true,
}: {
  className?: string;
  /** 暗色下是否把图标染成琥珀色（仅主窗口在用；悬浮面板的深色外观开关
   *  已收进「更多」菜单，不再渲染本按钮） */
  accent?: boolean;
}) {
  const [theme, setTheme] = useState<Theme>(() => loadTheme());
  const { t } = useI18n();

  // 双向同步闭环的按钮侧：本窗（面板 / 主窗口）以外的窗口切换主题后会广播
  // zbar://appearance-changed（.dark 类已由跟随方切好），但本按钮的状态只在
  // 挂载时读一次 localStorage——不重读会停在上一次的主题，出现「显示太阳
  // 但已是暗色」的错位（再点一次要按两下才回到亮色）。这里重读偏好同步图标；
  // 只读不写、不广播，自身点击触发的广播重读后同值（setState 幂等跳过），
  // 不构成回声。监听失败静默，保持挂载时读取的偏好。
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

  return (
    <button
      type="button"
      onClick={() => setTheme((t) => flipTheme(t))}
      className={`${className} ${
        accent && theme === "dark" ? "text-amber-500!" : ""
      }`}
      title={theme === "dark" ? t("layout.themeLight") : t("layout.themeDark")}
      aria-label={theme === "dark" ? t("layout.themeLight") : t("layout.themeDark")}
    >
      {theme === "dark" ? (
        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" className="h-3.5 w-3.5" aria-hidden>
          <circle cx="12" cy="12" r="4" />
          <path strokeLinecap="round" d="M12 2v2M12 20v2M4.93 4.93l1.41 1.41M17.66 17.66l1.41 1.41M2 12h2M20 12h2M4.93 19.07l1.41-1.41M17.66 6.34l1.41-1.41" />
        </svg>
      ) : (
        <svg viewBox="0 0 24 24" fill="currentColor" className="h-3.5 w-3.5" aria-hidden>
          <path d="M21 12.79A9 9 0 1 1 11.21 3 7 7 0 0 0 21 12.79z" />
        </svg>
      )}
    </button>
  );
}

/** 语言快捷切换（主界面 / 子页面顶栏一键切换中英文）。
 *  与设置页的语言胶囊读写同一 Context，切换后全站即时同步。 */
export function LanguageToggle({ className = "toolbar-btn" }: { className?: string }) {
  const { locale, setLocale, t } = useI18n();

  return (
    <button
      type="button"
      onClick={() => setLocale(locale === "zh" ? "en" : "zh")}
      className={`${className} text-[10px]! font-semibold tracking-wide`}
      title={t("common.switchLanguage")}
      aria-label={t("common.switchLanguage")}
    >
      {locale === "zh" ? "EN" : t("layout.langGlyph")}
    </button>
  );
}

/** 页面根容器 */
export function PageShell({ children }: { children: ReactNode }) {
  return <div className="flex flex-col h-full">{children}</div>;
}

/** 子页面顶部栏：← 返回 + 标题 + 右侧操作 */
export function PageHeader({
  title,
  onBack,
  right,
  subtitle,
  className = "",
}: {
  title: string;
  onBack?: () => void;
  right?: ReactNode;
  subtitle?: ReactNode;
  /** 附加类名（悬浮面板设置页用 p-pageheader 接新观感；默认不影响主窗口） */
  className?: string;
}) {
  const { t } = useI18n();
  return (
    <div
      className={`px-3 pt-2.5 pb-2 border-b border-slate-900/8 shrink-0 ${className}`.trim()}
    >
      <div className="flex items-center justify-between">
        {onBack ? (
          <button onClick={onBack} className="btn-ghost text-[11px] px-1 -ml-1">
            {t("layout.back")}
          </button>
        ) : (
          <span className="w-10" />
        )}
        <h1 className="text-[13px] font-bold text-slate-900/90 tracking-tight">
          {title}
        </h1>
        <div className="min-w-[2.5rem] flex justify-end items-center gap-0.5">
          <ThemeToggle />
          <LanguageToggle />
          {right}
        </div>
      </div>
      {subtitle && <div className="mt-2">{subtitle}</div>}
    </div>
  );
}

/** 可滚动内容区 */
export function PageBody({
  children,
  className = "",
}: {
  children: ReactNode;
  className?: string;
}) {
  return (
    <div className={`flex-1 overflow-y-auto px-3 py-2.5 ${className}`}>
      {children}
    </div>
  );
}

/** 底部操作栏 */
export function PageFooter({ children }: { children: ReactNode }) {
  return (
    <div className="px-3 py-1.5 border-t border-slate-900/8 flex items-center justify-between gap-2 shrink-0 text-[10px]">
      {children}
    </div>
  );
}

/** 设置/表单区块卡片 */
export function SettingsCard({
  title,
  action,
  hint,
  children,
  className = "",
}: {
  title: string;
  action?: ReactNode;
  hint?: string;
  children: ReactNode;
  /** 附加类名（悬浮面板设置页用 p-setcard 接新观感；默认不影响主窗口） */
  className?: string;
}) {
  return (
    <div className={`card-base rounded-2xl p-3 ${className}`.trim()}>
      <div className="flex items-center justify-between mb-2">
        <span className="section-title">{title}</span>
        {action}
      </div>
      {hint && (
        <p className="text-[9px] text-slate-500 leading-relaxed mb-2">{hint}</p>
      )}
      {children}
    </div>
  );
}

/** 内容区块卡片（带可选标题）
 *  card 传入稳定卡片 ID / 所属窗口页面后，接入统一的可调高度、折叠与列表
 *  展开能力；不传时保持原有纯展示卡片（既有调用零改动）。 */
export function SectionCard({
  title,
  action,
  children,
  className = "",
  card,
  cardSummary,
  list,
  bodyClassName,
}: {
  title?: string;
  action?: ReactNode;
  children: ReactNode | ((ctx: CardBodyContext) => ReactNode);
  className?: string;
  card?: CardFrameRef;
  /** 折叠时展示的摘要（标题 + 一行关键数字） */
  cardSummary?: ReactNode;
  list?: { total: number; collapsedCount: number };
  /** 正文容器附加类（图表卡需要 flex 撑满高度时使用） */
  bodyClassName?: string;
}) {
  const renderHead = (controls: ReactNode) => (
    <div className="flex items-center justify-between gap-1 mb-2">
      <span className="section-title min-w-0 truncate">{title}</span>
      <div className="flex items-center gap-1 shrink-0">
        {action}
        {controls}
      </div>
    </div>
  );

  if (card) {
    return (
      <CardFrame
        frame={card}
        className={`card-base rounded-2xl px-3 py-2.5 ${className}`}
        bodyClassName={bodyClassName}
        summary={cardSummary}
        list={list}
        head={renderHead}
      >
        {children}
      </CardFrame>
    );
  }

  return (
    <div className={`card-base rounded-2xl px-3 py-2.5 ${className}`}>
      {title && (
        <div className="flex items-center justify-between mb-2">
          <span className="section-title">{title}</span>
          {action}
        </div>
      )}
      {typeof children === "function" ? children({
        listExpanded: false,
        fixed: false,
        detail: "primary",
      }) : children}
    </div>
  );
}

/** 胶囊切换组（与面板分段控件同款玻璃底 + 白色滑块） */
export function PillGroup({
  children,
  className = "",
}: {
  children: ReactNode;
  className?: string;
}) {
  return <div className={`p-pillgroup ${className}`}>{children}</div>;
}

export function PillButton({
  active,
  onClick,
  children,
  className = "",
  disabled,
}: {
  active: boolean;
  onClick?: () => void;
  children: ReactNode;
  className?: string;
  disabled?: boolean;
}) {
  return (
    <button
      onClick={onClick}
      disabled={disabled}
      aria-pressed={active}
      className={`p-pill ${active ? "is-active" : ""} ${className}`}
    >
      {children}
    </button>
  );
}

/** 排序/筛选切换（小尺寸）：与面板分段控件同一套观感（浅底 + 白色滑块），
 *  只是压到 16px 高，塞得进卡片标题行。 */
export function SortToggle<T extends string>({
  options,
  value,
  onChange,
}: {
  options: { key: T; label: string }[];
  value: T;
  onChange: (v: T) => void;
  /** 兼容旧调用方的强调色参数（新版观感不再按品牌染色，占位保留） */
  accent?: "sky" | "emerald" | "orange" | "violet" | "indigo" | "teal";
}) {
  return (
    <div className="p-sort">
      {options.map((opt) => (
        <button
          key={opt.key}
          onClick={() => onChange(opt.key)}
          type="button"
          aria-pressed={value === opt.key}
          className="p-sort__item"
        >
          {opt.label}
        </button>
      ))}
    </div>
  );
}

/** 按钮变体 */
export function BtnPrimary({
  children,
  onClick,
  disabled,
  className = "",
}: {
  children: ReactNode;
  onClick?: () => void;
  disabled?: boolean;
  className?: string;
}) {
  return (
    <button
      onClick={onClick}
      disabled={disabled}
      className={`btn-primary ${className}`}
    >
      {children}
    </button>
  );
}

export function BtnSecondary({
  children,
  onClick,
  disabled,
  className = "",
}: {
  children: ReactNode;
  onClick?: () => void;
  disabled?: boolean;
  className?: string;
}) {
  return (
    <button
      onClick={onClick}
      disabled={disabled}
      className={`btn-secondary ${className}`}
    >
      {children}
    </button>
  );
}

/** 提示横幅 */
export function AlertBanner({
  type = "error",
  children,
}: {
  type?: "error" | "warning" | "info" | "success";
  children: ReactNode;
}) {
  const styles = {
    error: "bg-red-500/12 text-red-700 border-red-500/20",
    warning: "bg-amber-500/12 text-amber-800/90 border-amber-500/20",
    info: "bg-sky-500/10 text-sky-700/90 border-sky-500/20",
    success: "bg-emerald-500/10 text-emerald-700/90 border-emerald-500/20",
  };
  return (
    <div
      className={`mx-0 mb-2 px-2.5 py-1.5 rounded-xl border text-[11px] leading-relaxed ${styles[type]}`}
    >
      {children}
    </div>
  );
}

/** 空状态 */
export function EmptyState({
  title,
  hint,
  action,
}: {
  title: string;
  hint?: string;
  action?: ReactNode;
}) {
  return (
    <div className="flex-1 flex flex-col items-center justify-center px-6 text-center gap-2 py-10">
      <div className="w-10 h-10 rounded-2xl bg-slate-900/5 flex items-center justify-center mb-1">
        <div className="w-4 h-4 rounded-full bg-slate-400/30" />
      </div>
      <div className="text-xs text-slate-700/70 font-medium">{title}</div>
      {hint && (
        <div className="text-[10px] text-slate-500 leading-relaxed whitespace-pre-line max-w-[220px]">
          {hint}
        </div>
      )}
      {action}
    </div>
  );
}

/** 加载占位（text 缺省取词典「加载中…」） */
export function LoadingState({ text }: { text?: string }) {
  const { t } = useI18n();
  return (
    <div className="flex-1 flex items-center justify-center text-xs text-slate-500 py-10">
      {text ?? t("common.loading")}
    </div>
  );
}

/** 表单输入框 */
export function FormInput({
  label,
  children,
}: {
  label?: string;
  children: ReactNode;
}) {
  return (
    <label className="flex flex-col gap-1 text-[10px]">
      {label && <span className="text-slate-600">{label}</span>}
      {children}
    </label>
  );
}

export function InputBox({
  className = "",
  ...props
}: React.InputHTMLAttributes<HTMLInputElement>) {
  return (
    <input
      {...props}
      className={`input-box ${className}`}
    />
  );
}

/** 状态徽章 */
export function StatusBadge({
  children,
  color = "emerald",
}: {
  children: ReactNode;
  color?: "emerald" | "sky" | "amber" | "violet";
}) {
  const colors = {
    emerald: "bg-emerald-500/12 text-emerald-700",
    sky: "bg-sky-500/12 text-sky-700",
    amber: "bg-amber-500/12 text-amber-700",
    violet: "bg-violet-500/12 text-violet-700",
  };
  return (
    <span
      className={`px-1.5 py-0.5 rounded-full text-[9px] font-medium ${colors[color]}`}
    >
      {children}
    </span>
  );
}
