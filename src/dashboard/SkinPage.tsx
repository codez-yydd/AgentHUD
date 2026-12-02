import { useEffect, useRef, useState, type KeyboardEvent } from "react";
import { BrandIcon } from "../BrandIcon";
import { useI18n } from "../i18n";
import { SkinStandalonePanel } from "../SkinStandalonePanel";
import { ThemePanel } from "../ThemePanel";
import { WallpaperThumbModeContext } from "./wallpaperThumb";

const SKIN_TABS = [
  { id: "standalone", label: "theme.tabStandalone" },
  { id: "injected", label: "theme.tabInjected" },
] as const;

type SkinTab = (typeof SKIN_TABS)[number]["id"];

// 切换焦点后用 Enter 或空格激活，避免浏览标签时扫描 ZCode 安装目录。
function focusTab(event: KeyboardEvent<HTMLDivElement>) {
  const [first, last] = event.currentTarget.querySelectorAll("button");
  let next: HTMLButtonElement;
  switch (event.key) {
    case "Home":
      next = first;
      break;
    case "End":
      next = last;
      break;
    case "ArrowLeft":
    case "ArrowRight":
      next = event.target === first ? last : first;
      break;
    default:
      return;
  }
  event.preventDefault();
  next.focus();
}

export function SkinPage() {
  const { t } = useI18n();
  const [zcodeOpen, setZcodeOpen] = useState(false);
  const [tab, setTab] = useState<SkinTab>("standalone");
  const entryRef = useRef<HTMLButtonElement>(null);
  const backRef = useRef<HTMLButtonElement>(null);
  const hasOpened = useRef(false);

  useEffect(() => {
    if (zcodeOpen) {
      backRef.current?.focus();
    } else if (hasOpened.current) {
      entryRef.current?.focus();
    }
  }, [zcodeOpen]);

  if (!zcodeOpen) {
    return (
      <div className="db-page db-skin-hub-page">
        <header className="db-page__header">
          <h1 className="db-page__title">{t("dashboard.skin")}</h1>
        </header>
        <div className="db-skin-hub">
          <button
            ref={entryRef}
            type="button"
            className="db-skin-entry"
            onClick={() => {
              hasOpened.current = true;
              setTab("standalone");
              setZcodeOpen(true);
            }}
          >
            <span className="db-skin-entry__icon">
              <BrandIcon brand="zai" className="h-5 w-5" />
            </span>
            <span className="db-skin-entry__text">
              <span className="db-skin-entry__title">ZCode</span>
              <span className="db-skin-entry__desc">{t("theme.zcodeCardDesc")}</span>
            </span>
            <svg
              viewBox="0 0 24 24"
              fill="none"
              stroke="currentColor"
              strokeWidth="2"
              strokeLinecap="round"
              strokeLinejoin="round"
              className="db-skin-entry__arrow"
              aria-hidden
            >
              <path d="m9 18 6-6-6-6" />
            </svg>
          </button>
        </div>
      </div>
    );
  }

  return (
    <div className="db-skin-embed">
      <header className="db-skin-agent-header">
        <div className="db-skin-agent-title">
          <button
            ref={backRef}
            type="button"
            className="db-btn db-btn--sm"
            onClick={() => setZcodeOpen(false)}
          >
            {t("theme.backToAgents")}
          </button>
          <BrandIcon brand="zai" className="h-5 w-5 shrink-0" />
          <h1 className="db-page__title">ZCode</h1>
        </div>
        <div
          className="db-seg"
          role="tablist"
          aria-label={t("theme.tabList")}
          onKeyDown={focusTab}
        >
          {SKIN_TABS.map(({ id, label }) => (
            <button
              key={id}
              id={`skin-tab-${id}`}
              type="button"
              role="tab"
              aria-selected={tab === id}
              aria-controls={`skin-panel-${id}`}
              tabIndex={tab === id ? 0 : -1}
              className={`db-seg__btn${tab === id ? " db-seg__btn--active" : ""}`}
              onClick={() => setTab(id)}
            >
              {t(label)}
            </button>
          ))}
        </div>
      </header>

      {SKIN_TABS.map(({ id }) => (
        <div
          key={id}
          id={`skin-panel-${id}`}
          className="db-skin-panel"
          role="tabpanel"
          aria-labelledby={`skin-tab-${id}`}
          tabIndex={0}
          hidden={tab !== id}
        >
          {tab === id && (id === "standalone" ? (
            <SkinStandalonePanel />
          ) : (
            <WallpaperThumbModeContext.Provider value={true}>
              <ThemePanel />
            </WallpaperThumbModeContext.Provider>
          ))}
        </div>
      ))}
    </div>
  );
}
