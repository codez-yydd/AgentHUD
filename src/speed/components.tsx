import type { SpeedHudConfig } from "./types";
import type { SpeedT } from "./i18n";

const iconProps = {
  width: 15,
  height: 15,
  viewBox: "0 0 24 24",
  fill: "none",
  stroke: "currentColor",
  strokeWidth: 1.9,
  strokeLinecap: "round" as const,
  strokeLinejoin: "round" as const,
  "aria-hidden": true,
};

export function IconGauge() {
  return (
    <svg {...iconProps}>
      <path d="M4 15a8 8 0 1 1 16 0" />
      <path d="M12 15l4-5" />
      <circle cx="12" cy="15" r="1.6" fill="currentColor" stroke="none" />
      <path d="M5 19h14" />
    </svg>
  );
}
export function IconUser() {
  return (
    <svg {...iconProps}>
      <circle cx="12" cy="8" r="3.6" />
      <path d="M5 20c.8-4 3.4-6 7-6s6.2 2 7 6" />
    </svg>
  );
}
export function IconPin({ off = false }: { off?: boolean }) {
  return (
    <svg {...iconProps}>
      <path d="M9 3h6l-1 6 3 3H7l3-3-1-6Z" />
      <path d="M12 12v8" />
      {off && <path d="M4 4l16 16" />}
    </svg>
  );
}
export function IconBolt() {
  return (
    <svg {...iconProps}>
      <path d="M13 2 5 13h6l-1 9 8-12h-6l1-8Z" />
    </svg>
  );
}
export function IconCoin() {
  return (
    <svg {...iconProps}>
      <circle cx="12" cy="12" r="8.5" />
      <path d="M12 7v10M9.2 9.3c0-1.2 1.2-2 2.8-2s2.8.8 2.8 2-1.2 1.8-2.8 2.2-2.8 1-2.8 2.2 1.2 2 2.8 2 2.8-.8 2.8-2" />
    </svg>
  );
}
export function IconLayers() {
  return (
    <svg {...iconProps}>
      <path d="M12 3 3.5 8 12 13l8.5-5L12 3Z" />
      <path d="M3.5 12 12 17l8.5-5" />
      <path d="M3.5 16 12 21l8.5-5" />
    </svg>
  );
}
export function IconCalendar() {
  return (
    <svg {...iconProps}>
      <rect x="4" y="5" width="16" height="15" rx="3" />
      <path d="M8 3v4M16 3v4M4 10h16" />
    </svg>
  );
}
export function IconShield() {
  return (
    <svg {...iconProps}>
      <path d="M12 3 5 6v5c0 4.5 2.8 8.1 7 10 4.2-1.9 7-5.5 7-10V6l-7-3Z" />
      <path d="M9 12l2.2 2.2L15.5 10" />
    </svg>
  );
}
export function IconGrip() {
  return (
    <svg {...iconProps} width={13} height={13}>
      <circle cx="9" cy="6" r="1.1" fill="currentColor" stroke="none" />
      <circle cx="15" cy="6" r="1.1" fill="currentColor" stroke="none" />
      <circle cx="9" cy="12" r="1.1" fill="currentColor" stroke="none" />
      <circle cx="15" cy="12" r="1.1" fill="currentColor" stroke="none" />
      <circle cx="9" cy="18" r="1.1" fill="currentColor" stroke="none" />
      <circle cx="15" cy="18" r="1.1" fill="currentColor" stroke="none" />
    </svg>
  );
}

export function MiniToolbar({
  config,
  pinnedName,
  canPin,
  onMode,
  onTogglePin,
  t,
  dragProps,
}: {
  config: SpeedHudConfig;
  pinnedName: string;
  canPin: boolean;
  onMode: (mode: SpeedHudConfig["mode"]) => void;
  onTogglePin: () => void;
  t: SpeedT;
  dragProps: Record<string, string>;
}) {
  const pinned = !!config.pin;
  return (
    <div className="mini-toolbar" role="toolbar" aria-label="Speed HUD controls">
      <span className="mini-toolbar__grip" {...dragProps} title={t("toolbar.drag")}>
        <IconGrip />
      </span>
      <div className="mini-toolbar__seg" role="tablist">
        <button
          type="button"
          role="tab"
          aria-selected={config.mode === "dashboard"}
          className={`mini-btn ${config.mode === "dashboard" ? "is-active" : ""}`}
          title={t("toolbar.modeToDashboard")}
          onClick={() => onMode("dashboard")}
        >
          <IconGauge />
          <span>{t("mode.dashboard")}</span>
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={config.mode === "character"}
          className={`mini-btn ${config.mode === "character" ? "is-active" : ""}`}
          title={t("toolbar.modeToCharacter")}
          onClick={() => onMode("character")}
        >
          <IconUser />
          <span>{t("mode.character")}</span>
        </button>
      </div>
      <span className="mini-toolbar__sep" aria-hidden="true" />
      <button
        type="button"
        className={`mini-btn mini-btn--pin ${pinned ? "is-active" : ""}`}
        disabled={!pinned && !canPin}
        title={pinned ? t("toolbar.autoAction") : t("toolbar.pin", { name: pinnedName })}
        onClick={onTogglePin}
      >
        <IconPin off={pinned} />
        <span className="mini-btn__label">{pinned ? `${t("toolbar.fixed")} · ${pinnedName}` : t("toolbar.auto")}</span>
      </button>
      {config.clickThrough && (
        <>
          <span className="mini-toolbar__sep" aria-hidden="true" />
          <span className="mini-toolbar__hint">{t("toolbar.passthrough")}</span>
        </>
      )}
    </div>
  );
}
