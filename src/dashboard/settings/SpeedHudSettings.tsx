/**
 * 主窗口设置页「桌面速度悬浮窗」分区：
 * - 总开关 / 模式（仪表盘·角色）/ 窗口缩放 / 角色来源 / 手选固定 / 额外角色目录（只读）/
 *   本地自选图 / 鼠标穿透；每次修改立即 set_speed_hud_config 落盘并应用到悬浮窗。
 */
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { convertFileSrc } from "@tauri-apps/api/core";
import { open } from "@tauri-apps/plugin-dialog";
import { useI18n } from "../../i18n";
import type { MessageKey } from "../../i18n";
import {
  getSpeedHudConfig, previewSpeedHudZoom,
  listSpeedCharacters, installSpeedCharacter, onPackChange,
  setSpeedHudConfig,
} from "../../speed/api";
import type { SpeedCharacterPack, SpeedHudConfig, SpeedHudMode } from "../../speed/types";
import {
  AGENT_VENDOR,
  characterDisplayName,
  pinOptions,
} from "../../speed/speedModel";
import {
  VENDORS,
  vendorForPack,
  vendorLabel,
} from "../../speed/vendors";
import { LiveSpeedSettings } from "./LiveSpeedSettings";
import { ToggleSwitch } from "./controls";
import "./speedHudSettings.css";

function ZoomSlider({ zoom, disabled, label, onCommit }: {
  zoom: number;
  disabled: boolean;
  label: string;
  onCommit: (zoom: number) => void;
}) {
  const [draft, setDraft] = useState<number | null>(null);
  const current = Math.round(zoom * 100);
  const percent = draft ?? current;
  const dragging = useRef(false);
  const pending = useRef<number | null>(null);

  const frame = useRef(0);
  useEffect(() => () => {
    cancelAnimationFrame(frame.current);
    if (pending.current !== null) void previewSpeedHudZoom(zoom).catch(console.warn);
  }, [zoom]);

  // Coalesce rapid pointer events without writing config on every frame.
  function preview() {
    if (frame.current) return;
    frame.current = requestAnimationFrame(() => {
      frame.current = 0;
      if (pending.current !== null) void previewSpeedHudZoom(pending.current / 100).catch(console.warn);
    });
  }

  function commit() {
    dragging.current = false;
    cancelAnimationFrame(frame.current);
    frame.current = 0;
    const next = pending.current;
    pending.current = null;
    setDraft(null);
    if (next === null) return;
    if (next !== current) onCommit(next / 100);
    else void previewSpeedHudZoom(zoom).catch(console.warn);
  }

  return (
    <div className="db-iset-sliderbar speed-hud-zoom">
      <input
        type="range"
        className="db-iset-range"
        min={1} max={150} step={1}
        disabled={disabled}
        aria-label={label}
        aria-valuetext={percent + "%"}
        value={percent}
        style={{ "--range-pct": ((percent - 1) / 149) * 100 + "%" } as React.CSSProperties}
        onPointerDown={e => {
          dragging.current = true;
          e.currentTarget.setPointerCapture(e.pointerId);
        }}
        onKeyDown={e => {
          if (["ArrowLeft", "ArrowRight", "ArrowUp", "ArrowDown", "Home", "End", "PageUp", "PageDown"].includes(e.key)) dragging.current = true;
        }}
        onChange={e => {
          pending.current = e.currentTarget.valueAsNumber;
          setDraft(pending.current);
          if (dragging.current) preview();
          else commit();
        }}
        onPointerUp={commit}
        onLostPointerCapture={commit}
        onKeyUp={commit}
        onBlur={commit}
      />
      <output className="db-iset-value">{percent}%</output>
    </div>
  );
}

function packMeta(pack: SpeedCharacterPack, t: (k: MessageKey, vars?: Record<string, string | number>) => string): string {
  return t("speedHud.packMeta", {
    poses: pack.poses.length,
    states: pack.states.length,
    version: pack.packVersion,
  });
}

function originLabel(origin: string, t: (k: MessageKey) => string): string {
  if (origin === "agenthud") return t("speedHud.originLibrary");
  return t("speedHud.originExtra");
}

export function SpeedHudSettings() {
  const { t, locale } = useI18n();
  const [config, setConfig] = useState<SpeedHudConfig | null>(null);
  const [packs, setPacks] = useState<SpeedCharacterPack[]>([]);
  const [scanning, setScanning] = useState(true);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [savedFlash, setSavedFlash] = useState(false);
  const [previewBroken, setPreviewBroken] = useState<Record<string, boolean>>({});
  const [expanded, setExpanded] = useState(false);
  const [downloading, setDownloading] = useState("");
  const stopDownloads = useRef(false);
  const alive = useRef(true);
  const flashTimer = useRef<number | null>(null);

  useEffect(() => {
    alive.current = true;
    getSpeedHudConfig()
      .then((c) => {
        if (alive.current) setConfig(c);
      })
      .catch((e) => {
        if (alive.current) setError(t("speedHud.error", { msg: String(e) }));
      });
    return () => {
      alive.current = false;
      if (flashTimer.current) window.clearTimeout(flashTimer.current);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const refreshPacks = useCallback(async () => {
    setScanning(true);
    try {
      const list = await listSpeedCharacters();
      if (alive.current) setPacks(Array.isArray(list) ? list : []);
    } catch {
      if (alive.current) setPacks([]);
    } finally {
      if (alive.current) setScanning(false);
    }
  }, []);

  useEffect(() => {
    void refreshPacks();
    const stop = onPackChange(() => void refreshPacks());
    return () => { void stop.then(unlisten => unlisten()); };
  }, [refreshPacks]);

  const missing = VENDORS.filter(v => !packs.some(p => p.id === v.packId));
  async function downloadAll() {
    stopDownloads.current = false;
    setError(null);
    try {
      for (const v of missing) {
        if (stopDownloads.current) break;
        if (alive.current) setDownloading(vendorLabel(v,locale));
        await installSpeedCharacter(v.packId);
      }
    } catch (e) {
      if (alive.current) setError(t("speedHud.error", { msg:String(e) }));
    } finally {
      if (alive.current) { setDownloading(""); void refreshPacks(); }
    }
  }

  /** 乐观更新 + 立即应用；失败回滚并读取后端真值。 */
  const update = useCallback(async (patch: Partial<SpeedHudConfig>) => {
    if (!config || saving) return;
    const prev = config;
    const next: SpeedHudConfig = { ...config, ...patch };
    setConfig(next);
    setError(null);
    setSaving(true);
    try {
      const saved = await setSpeedHudConfig(next);
      if (!alive.current) return;
      setConfig(saved);
      setSavedFlash(true);
      if (flashTimer.current) window.clearTimeout(flashTimer.current);
      flashTimer.current = window.setTimeout(() => setSavedFlash(false), 2200);
      if ((saved.extraDirs ?? []).join("|") !== (prev.extraDirs ?? []).join("|")) {
        await refreshPacks();
      }
    } catch (e) {
      if (!alive.current) return;
      setError(t("speedHud.error", { msg: String(e) }));
      try {
        const fresh = await getSpeedHudConfig();
        if (alive.current) setConfig(fresh);
        if (patch.zoom !== undefined) void previewSpeedHudZoom(fresh.zoom).catch(console.warn);
      } catch {
        if (alive.current) setConfig(prev);
        if (patch.zoom !== undefined) void previewSpeedHudZoom(prev.zoom).catch(console.warn);
      }
    } finally {
      if (alive.current) setSaving(false);
    }
  }, [config, saving, refreshPacks, t]);

  const addDirectory = useCallback(async () => {
    try {
      const picked = await open({
        directory: true,
        multiple: false,
        title: t("speedHud.addDir"),
      });
      if (typeof picked === "string" && picked.trim() && config && !config.extraDirs.includes(picked)) {
        await update({ extraDirs: [...config.extraDirs, picked] });
      }
    } catch (e) {
      setError(t("speedHud.dialogFailed", { msg: String(e) }));
    }
  }, [config, update, t]);

  const chooseImage = useCallback(async () => {
    try {
      const picked = await open({
        multiple: false,
        directory: false,
        title: t("speedHud.chooseImage"),
        filters: [{ name: "Images", extensions: ["png", "jpg", "jpeg", "webp", "gif", "bmp"] }],
      });
      if (typeof picked === "string" && picked.trim()) {
        await update({ customImage: picked });
      }
    } catch (e) {
      setError(t("speedHud.dialogFailed", { msg: String(e) }));
    }
  }, [update, t]);

  const options = useMemo(() => pinOptions(packs), [packs]);
  const mappedVendorIds = useMemo(() => {
    const s = new Set<string>();
    for (const o of options) if (o.vendor && o.pack) s.add(o.vendor.id);
    return s;
  }, [options]);
  const extraPackOptions = useMemo(
    () => options.filter((o) => !o.vendor),
    [options]
  );
  const pinValue = config?.pin ?? "";
  // 配置里的 pin 可能指向当前未发现的包/厂商：保留为可选项，避免 select 值失配显示空白
  const orphanPin = pinValue && !options.some((o) => o.value === pinValue) ? pinValue : null;

  if (!config) {
    return (
      <section className="db-set-row">
        <div className="db-set-row__text">
          <h2 className="db-set-row__title">{t("speedHud.title")}</h2>
          <p className="db-set-row__desc">{error ?? t("speedHud.loading")}</p>
        </div>
      </section>
    );
  }

  const disabled = saving;

  return (
    <>
      {/* 总开关 */}
      <section className="db-set-row">
        <div className="db-set-row__text">
          <h2 className="db-set-row__title">{t("speedHud.enable")}</h2>
          <p className="db-set-row__desc">{t("speedHud.enableHint")}</p>
        </div>
        <div className="speed-hud-set" style={{ flexDirection: "column", alignItems: "flex-end", gap: 6 }}>
          <ToggleSwitch
            checked={config.enabled}
            disabled={disabled}
            title={t("speedHud.enable")}
            onChange={(next) => void update({ enabled: next })}
          />
          <span className="speed-hud-set-status speed-hud-set-status--ok" style={{ minHeight: 16 }}>
            {saving ? t("speedHud.saving") : savedFlash ? t("speedHud.saved") : ""}
          </span>
        </div>
      </section>

      <LiveSpeedSettings config={config} disabled={disabled} update={update}/>
      {config.enabled && (
        <>
          {/* 模式 */}
          <section className="db-set-row">
            <div className="db-set-row__text">
              <h2 className="db-set-row__title">{t("speedHud.mode")}</h2>
              <p className="db-set-row__desc">{t("speedHud.modeHint")}</p>
            </div>
            <div className="db-seg db-set-seg" role="radiogroup" aria-label={t("speedHud.mode")}>
              {(["dashboard", "character"] as SpeedHudMode[]).map((mode) => (
                <button
                  key={mode}
                  type="button"
                  role="radio"
                  aria-checked={config.mode === mode}
                  disabled={disabled}
                  className={`db-seg__btn ${config.mode === mode ? "db-seg__btn--active" : ""}`}
                  onClick={() => void update({ mode })}
                >
                  {mode === "dashboard" ? t("speedHud.modeDashboard") : t("speedHud.modeCharacter")}
                </button>
              ))}
            </div>
          </section>

          {/* 窗口缩放 */}
          <section className="db-set-row">
            <div className="db-set-row__text">
              <h2 className="db-set-row__title">{t("speedHud.zoom")}</h2>
              <p className="db-set-row__desc">{t("speedHud.zoomHint")}</p>
            </div>
            <ZoomSlider
              zoom={config.zoom}
              disabled={disabled}
              label={t("speedHud.zoom")}
              onCommit={zoom => void update({ zoom })}
            />
          </section>

          {/* 角色来源 + 固定角色 */}
          <section className="db-set-row">
            <div className="db-set-row__text">
              <h2 className="db-set-row__title">{t("speedHud.characterSource")}</h2>
              <p className="db-set-row__desc">{t("speedHud.characterSourceHint")}</p>
            </div>
            <div className="speed-hud-set">
              <span>{VENDORS.length - missing.length}/{VENDORS.length} {downloading}</span>
              {downloading ? <button type="button" className="db-btn" onClick={() => {stopDownloads.current=true;}}>
                {t("speedHud.stopDownload")}
              </button> : <button type="button" className="db-btn" disabled={scanning || !missing.length} onClick={() => void downloadAll()}>
                {t("speedHud.downloadAll")}
              </button>}
            </div>
          </section>

          <section className="db-set-row">
            <div className="db-set-row__text">
              <h2 className="db-set-row__title">{t("speedHud.pin")}</h2>
              <p className="db-set-row__desc">{t("speedHud.pinHint")}</p>
            </div>
            <div className="speed-hud-set">
              <select
                className="speed-hud-set-select"
                aria-label={t("speedHud.pin")}
                value={pinValue}
                disabled={disabled}
                onChange={(e) => void update({ pin: e.target.value || null, customImage: null })}
              >
                <option value="">{t("speedHud.pinAuto")}</option>
                {VENDORS.map((v) => {
                  const hasPack = mappedVendorIds.has(v.id);
                  const opt = options.find((o) => o.vendor?.id === v.id);
                  const name = opt?.pack ? characterDisplayName(opt.pack, v, locale) : vendorLabel(v, locale);
                  return (
                    <option key={v.id} value={v.id}>
                      {hasPack
                        ? t("speedHud.pinWithPack", { vendor: name })
                        : t("speedHud.pinDownload", { vendor: name })}
                    </option>
                  );
                })}
                {extraPackOptions.map((o) => (
                  <option key={o.value} value={o.value}>
                    {o.pack ? characterDisplayName(o.pack, vendorForPack(o.pack) ?? AGENT_VENDOR, locale) : o.value}
                  </option>
                ))}
                {orphanPin && <option value={orphanPin}>{orphanPin}</option>}
              </select>
            </div>
          </section>

          {/* 角色包 + 目录 */}
          <section className="db-set-row" style={{ alignItems: "flex-start" }}>
            <div className="db-set-row__text" style={{ maxWidth: "none", flex: "1 1 100%" }}>
              <h2 className="db-set-row__title">
                {scanning
                  ? t("speedHud.packsScanning")
                  : packs.length > 0
                    ? t("speedHud.packsFound", { n: packs.length })
                    : t("speedHud.packsNone")}
              </h2>
              <p className="db-set-row__desc">{t("speedHud.dirHintAuto")}</p>

              <div className="speed-hud-set-block">
                {packs.length > 0 && (
                  <div className="speed-hud-set-packs">
                    {packs.slice(0, expanded ? packs.length : 6).map((pack) => {
                      const v = vendorForPack(pack) ?? AGENT_VENDOR;
                      const name = characterDisplayName(pack, v, locale);
                      const artist = pack.artist && typeof pack.artist === "object" && "name" in pack.artist
                        ? String((pack.artist as { name?: unknown }).name ?? "")
                        : "";
                      const canPreview = !!pack.previewPath && !previewBroken[pack.id];
                      return (
                        <div className="speed-hud-set-pack" key={pack.id}>
                          {canPreview ? (
                            <img
                              className="speed-hud-set-pack__thumb"
                              src={convertFileSrc(pack.previewPath!)}
                              alt={t("speedHud.previewAlt")}
                              loading="lazy"
                              onError={() => setPreviewBroken((prev) => ({ ...prev, [pack.id]: true }))}
                            />
                          ) : (
                            <span className="speed-hud-set-pack__ph" style={{ background: `linear-gradient(135deg, ${v.accent}, ${v.accent2})` }}>
                              {name.slice(0, 1).toUpperCase()}
                            </span>
                          )}
                          <div className="speed-hud-set-pack__body">
                            <span className="speed-hud-set-pack__name">
                              <span className="speed-hud-set-pack__dot" style={{ background: v.accent }} />
                              {name}
                              <span style={{ opacity: 0.5, fontWeight: 500 }}>{pack.id}</span>
                            </span>
                            <span className="speed-hud-set-pack__meta">{packMeta(pack, t)}</span>
                            <span className="speed-hud-set-pack__meta">
                              {originLabel(pack.origin, t)}
                              {artist ? ` · ${t("speedHud.artist", { name: artist })}` : ""}
                            </span>
                            {pack.license && (
                              <span className="speed-hud-set-pack__credit" title={pack.license}>
                                {t("speedHud.license", { text: pack.license })}
                              </span>
                            )}
                          </div>
                        </div>
                      );
                    })}
                  </div>
                )}
                {packs.length > 6 && (
                  <button type="button" className="db-btn db-btn--sm" aria-expanded={expanded} onClick={() => setExpanded(v=>!v)}>
                    {expanded ? t("speedHud.collapse") : t("speedHud.morePacks", { n: packs.length - 6 })}
                  </button>
                )}

                {/* 额外角色目录（只读扫描） */}
                <div className="speed-hud-set" style={{ justifyContent: "flex-start", gap: 8, marginTop: 4 }}>
                  <button type="button" className="db-btn" disabled={disabled} onClick={() => void addDirectory()}>
                    {t("speedHud.addDir")}
                  </button>
                  <button type="button" className="db-btn" disabled={disabled || scanning} onClick={() => void refreshPacks()}>
                    {t("speedHud.rescan")}
                  </button>
                </div>
                <p className="speed-hud-set-note">{t("speedHud.dirsHint")}</p>
                {config.extraDirs.length === 0 ? (
                  <p className="speed-hud-set-note">{t("speedHud.noDirs")}</p>
                ) : (
                  <div className="speed-hud-set-dirs">
                    {config.extraDirs.map((dir) => (
                      <div className="speed-hud-set-dir" key={dir}>
                        <code title={dir}>{dir}</code>
                        <button
                          type="button"
                          className="db-btn db-btn--sm"
                          disabled={disabled}
                          onClick={() => void update({ extraDirs: config.extraDirs.filter((d) => d !== dir) })}
                        >
                          {t("speedHud.removeDir")}
                        </button>
                      </div>
                    ))}
                  </div>
                )}
              </div>
            </div>
          </section>

          {/* 本地自选图 */}
          <section className="db-set-row">
            <div className="db-set-row__text">
              <h2 className="db-set-row__title">{t("speedHud.customImage")}</h2>
              <p className="db-set-row__desc">{t("speedHud.customImageHint")}</p>
              <p className="speed-hud-set-note" style={{ marginTop: 4 }}>
                {config.customImage ? config.customImage : t("speedHud.noImage")}
              </p>
            </div>
            <div className="speed-hud-set">
              <button type="button" className="db-btn" disabled={disabled} onClick={() => void chooseImage()}>
                {t("speedHud.chooseImage")}
              </button>
              {config.customImage && (
                <button type="button" className="db-btn" disabled={disabled} onClick={() => void update({ customImage: null })}>
                  {t("speedHud.clearImage")}
                </button>
              )}
            </div>
          </section>

          {/* 鼠标穿透 */}
          <section className="db-set-row">
            <div className="db-set-row__text">
              <h2 className="db-set-row__title">{t("speedHud.clickThrough")}</h2>
              <p className="db-set-row__desc">{t("speedHud.clickThroughHint")}</p>
              {config.clickThrough && <p className="speed-hud-set-notice">{t("speedHud.clickThroughNotice")}</p>}
            </div>
            <ToggleSwitch
              checked={config.clickThrough}
              disabled={disabled}
              title={t("speedHud.clickThrough")}
              onChange={(next) => void update({ clickThrough: next })}
            />
          </section>

          {error && <p className="speed-hud-set-status speed-hud-set-status--err">{error}</p>}
          <p className="speed-hud-set-note" style={{ padding: "2px 0 8px" }}>
            {t("speedHud.windowNote")}
            <br />
            {t("speedHud.footerNote")}
          </p>
        </>
      )}

      {error && !config.enabled && (
        <p className="speed-hud-set-status speed-hud-set-status--err">{error}</p>
      )}
    </>
  );
}
