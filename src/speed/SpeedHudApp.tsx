/**
 * 桌面速度悬浮窗根组件。
 * - 数据：每 500ms 轮询 get_speed_hud_snapshot（后端只读近窗行 + 3s 并发聚合）；空闲归零；
 * - 展示：仪表盘与角色模式共用实时快照。
 * - 角色：自动跟随最快模型厂商，或按 config.pin 手选固定（按需安装）；
 * - 配置：Tauri 下经 set_speed_hud_config 落盘 + 热推，预览模式下仅本地生效。
 */
import { useCallback, useEffect, useMemo, useRef, useState, type CSSProperties } from "react";
import type { PoseBand, SpeedCharacterPack, SpeedHudConfig, SpeedHudSnapshot } from "./types";
import {
  IS_TAURI,
  getSpeedHudConfig,
  getSpeedHudSnapshot,
  listSpeedCharacters, installSpeedCharacter, onPackChange,
  onSpeedHudConfig,
  setSpeedHudConfig,
} from "./api";
import { useCharacterCatalog } from "./catalog";
import { previewParams } from "./preview";
import { makeT, readSpeedLocale, type SpeedLocale, type SpeedT } from "./i18n";
import {
  AGENT_VENDOR,
  fastestVendor,
  selectCharacter,
  SpeedSmoother,
  PoseDirector,
  bandForTps,
  intensityForTps,
  type CharacterChoice,
} from "./speedModel";
import type { VendorDef } from "./vendors";
import { MiniToolbar } from "./components";
import { Dashboard } from "./Dashboard";
import { Wings } from "./Wings";
import { CharacterStage, type StageInfo } from "./CharacterStage";
import { charDisplayName } from "./stageName";

const DRAG: Record<string, string> = IS_TAURI ? { "data-tauri-drag-region": "" } : {};

const EMPTY_STAGE: StageInfo = { source: "empty", packId: null, pose: null, phase: "empty", error: null };

export function SpeedHudApp() {
  const preview = !IS_TAURI;
  const q = useMemo(() => (preview ? previewParams() : new URLSearchParams()), [preview]);
  const forcedPose = preview && q.get("pose") && q.get("pose") !== "auto" ? q.get("pose") : null;
  const freezeSec = useMemo(() => {
    if (!preview) return null;
    const raw = q.get("freeze");
    if (raw == null || raw === "") return null;
    const v = Number(raw);
    return Number.isFinite(v) ? v : null;
  }, [preview, q]);

  // ===== 语言（与主窗口共用 zbar-locale；预览可用 ?lang=）=====
  const [locale, setLocale] = useState<SpeedLocale>(() => {
    const ql = preview ? previewParams().get("lang") : null;
    if (ql === "en" || ql === "zh") return ql;
    return readSpeedLocale();
  });
  const t: SpeedT = useMemo(() => makeT(locale), [locale]);
  useEffect(() => {
    document.documentElement.lang = locale === "en" ? "en" : "zh-CN";
  }, [locale]);
  useEffect(() => {
    if (preview) {
      setLocale(q.get("lang") === "en" ? "en" : q.get("lang") === "zh" ? "zh" : readSpeedLocale());
      return;
    }
    const sync = () => setLocale(readSpeedLocale());
    window.addEventListener("storage", sync);
    const timer = window.setInterval(sync, 2000);
    return () => {
      window.removeEventListener("storage", sync);
      window.clearInterval(timer);
    };
  }, [preview, q]);

  // ===== 配置 =====
  const [config, setConfig] = useState<SpeedHudConfig | null>(null);
  const [configError, setConfigError] = useState<string | null>(null);
  useEffect(() => {
    let cancelled = false;
    let unlisten: (() => void) | undefined;
    getSpeedHudConfig()
      .then((c) => {
        if (!cancelled) setConfig(c);
      })
      .catch((e) => {
        if (!cancelled) {
          setConfigError(String(e));
          // 读取失败也渲染一个安全的默认配置（不写回）
          setConfig({
            enabled: true, mode: "dashboard", pin: null,
            extraDirs: [], customImage: null, clickThrough: false, zoom: 0.7, pos: null,
          });
        }
      });
    onSpeedHudConfig((next) => {
      if (!cancelled) setConfig(next);
    })
      .then((fn) => {
        if (cancelled) fn();
        else unlisten = fn;
      })
      .catch(() => {});
    return () => {
      cancelled = true;
      unlisten?.();
    };
  }, []);

  const applyConfig = useCallback((next: SpeedHudConfig) => {
    setConfig(next);
    setSpeedHudConfig(next)
      .then((saved) => setConfig(saved))
      .catch((e) => setConfigError(String(e)));
  }, []);

  const patchConfig = useCallback((patch: Partial<SpeedHudConfig>) => {
    if (!config) return;
    setConfigError(null);
    applyConfig({ ...config, ...patch });
  }, [applyConfig, config]);

  // ===== 数据轮询（1s；页面隐藏不查；请求完成后才排下一次，绝不重叠）=====
  const [snapshot, setSnapshot] = useState<SpeedHudSnapshot | null>(null);
  const [stale, setStale] = useState(false);
  const [history, setHistory] = useState<number[]>([]);
  const snapshotRef = useRef<SpeedHudSnapshot | null>(null);
  snapshotRef.current = snapshot;
  useEffect(() => {
    let stopped = false;
    let timer = 0;
    let failures = 0;
    let busy = false;
    let lastBucket = 0;
    const tick = async () => {
      if (stopped || busy) return;
      if (document.hidden) {
        timer = window.setTimeout(tick, 2000);
        return;
      }
      busy = true;
      const started = performance.now();
      try {
        const s = await getSpeedHudSnapshot();
        if (stopped) return;
        failures = 0;
        setSnapshot(s);
        setStale(false);
        const bucket = Math.floor(s.ts / 1000);
        const sameSecond = bucket === lastBucket;
        lastBucket = bucket;
        setHistory(prev => [...(sameSecond ? prev.slice(0,-1) : prev.slice(-47)), s.totalTps]);
      } catch {
        if (stopped) return;
        failures += 1;
        if (failures >= 2) { setStale(true); setSnapshot(null); }
      } finally { busy = false; }
      if (!stopped) timer = window.setTimeout(tick, Math.max(50,500-(performance.now()-started)));
    };
    void tick();
    const onVisible = () => {
      if (!document.hidden) {
        window.clearTimeout(timer);
        void tick();
      }
    };
    document.addEventListener("visibilitychange", onVisible);
    return () => {
      stopped = true;
      window.clearTimeout(timer);
      document.removeEventListener("visibilitychange", onVisible);
    };
  }, []);

  // ===== 角色包列表（配置 extraDirs 变化时重新扫描；只读）=====
  const [packs, setPacks] = useState<SpeedCharacterPack[]>([]);
  const { vendors, ready: catalogReady } = useCharacterCatalog(locale, false, packs);
  const extraKey = config ? config.extraDirs.join("|") : "";
  const [scanned,setScanned] = useState(false);
  const [revision,rescan] = useState(0);
  useEffect(() => {
    const stop = onPackChange(() => rescan(v => v+1));
    return () => { void stop.then(unlisten => unlisten()); };
  }, []);
  const needsPacks = config?.mode === "character" && !config.customImage;
  useEffect(() => {
    if (!needsPacks) { setScanned(false); return; }
    let cancelled = false;
    listSpeedCharacters()
      .then((list) => {
        if (!cancelled) setPacks(previous => list.map(pack =>
          previous.find(p => p.id === pack.id && p.dir === pack.dir && p.packVersion === pack.packVersion) ?? pack
        ));
      })
      .catch(() => {
        if (!cancelled) setPacks([]);
      }).finally(() => { if (!cancelled) setScanned(true); });
    return () => {
      cancelled = true;
    };
  }, [extraKey, needsPacks, revision]);

  // ===== 速度平滑 + 档位导演（rAF；空闲归零）=====
  const targetRef = useRef(0);
  targetRef.current = snapshot ? snapshot.totalTps : 0;
  const [view, setViewRaw] = useState<{ tps: number; band: PoseBand }>({ tps: 0, band: "idle" });
  const setView = useCallback((next: { tps: number; band: PoseBand }) => {
    setViewRaw((prev) => (prev.band === next.band && Math.abs(prev.tps - next.tps) < 0.015 ? prev : next));
  }, []);
  useEffect(() => {
    let raf = 0;
    let last = performance.now();
    let lastStateAt = 0;
    const smoother = new SpeedSmoother(360);
    const director = new PoseDirector("idle");
    // 浏览器预览 / 截图：首帧读到数据时直接落到稳态值（生产 Tauri 仍走平滑 + 档位确认）
    let previewSeeded = false;
    const loop = (now: number) => {
      raf = requestAnimationFrame(loop);
      const dt = now - last;
      last = now;
      const target = targetRef.current;
      const active = target > 0.05;
      if (!IS_TAURI && !previewSeeded && target > 0) {
        previewSeeded = true;
        smoother.value = target;
        director.force(bandForTps(target, true), now);
      }
      const tps = smoother.update(target, dt);
      const band = director.update(bandForTps(tps, active), now);
      // 状态最多 30fps 更新，降低 React 重绘开销
      if (now - lastStateAt >= 32) {
        lastStateAt = now;
        setView({ tps, band });
      }
    };
    raf = requestAnimationFrame(loop);
    return () => cancelAnimationFrame(raf);
  }, [setView]);

  // ===== 角色选择：最快模型自动 / 手选固定；空闲保持上一次厂商 =====
  const lastVendorRef = useRef<VendorDef | null>(null);
  const autoVendor = fastestVendor(snapshot, vendors);
  if (autoVendor) lastVendorRef.current = autoVendor;
  const choice: CharacterChoice = useMemo(() => {
    if (!config) {
      return { pack: null, vendor: AGENT_VENDOR, pinned: false };
    }
    return selectCharacter(packs, snapshot, config.pin, lastVendorRef.current, vendors);
  }, [packs, snapshot, config, vendors]);

  const [failed, setFailed] = useState<string | null>(null);
  const [attempt, retry] = useState(0);
  const missingId = needsPacks && scanned && catalogReady && !choice.pack && IS_TAURI && choice.vendor.id !== "agent" ? choice.vendor.packId : null;
  useEffect(() => {
    if (!missingId) return;
    let cancelled = false;
    // Let the initial snapshot arrive before downloading the idle default.
    const timer = window.setTimeout(() => {
      setFailed(null);
      installSpeedCharacter(missingId, locale).then(() => {
        if (!cancelled) rescan(v => v+1);
      }).catch(() => { if (!cancelled) setFailed(missingId); });
    }, 350);
    return () => { cancelled = true; window.clearTimeout(timer); };
  }, [missingId, attempt, locale]);
  const downloadFailed = !!missingId && failed === missingId;
  const pinned = !!config?.pin;
  const accent = choice.vendor.accent;
  const accent2 = choice.vendor.accent2;
  const intensity = intensityForTps(view.tps);
  const active = view.tps > 0.05;
  const displayName = charDisplayName(choice.pack, choice.vendor, locale);
  const canPin = !!choice.pack || choice.vendor.id !== "agent";

  // ===== 舞台状态（data-* 供调试/截图验证）=====
  const [stageInfo, setStageInfo] = useState<StageInfo>(EMPTY_STAGE);
  const onStageInfo = useCallback((info: StageInfo) => {
    setStageInfo((prev) =>
      prev.source === info.source && prev.packId === info.packId && prev.pose === info.pose &&
      prev.phase === info.phase && prev.error === info.error
        ? prev
        : info
    );
  }, []);

  const [reducedMotion, setReducedMotion] = useState(false);
  useEffect(() => {
    const mq = window.matchMedia?.("(prefers-reduced-motion: reduce)");
    if (!mq) return;
    const sync = () => setReducedMotion(mq.matches);
    sync();
    mq.addEventListener?.("change", sync);
    return () => mq.removeEventListener?.("change", sync);
  }, []);

  const togglePin = useCallback(() => {
    if (!config) return;
    setConfigError(null);
    if (config.pin) {
      patchConfig({ pin: null });
    } else if (canPin) {
      patchConfig({ pin: choice.pack ? choice.pack.id : choice.vendor.id });
    }
  }, [canPin, choice, config, patchConfig]);

  const onMode = useCallback((mode: SpeedHudConfig["mode"]) => {
    if (config && config.mode !== mode) patchConfig({ mode });
  }, [config, patchConfig]);

  if (!config) {
    return <div className={`speed-hud is-booting ${preview ? "is-preview" : ""}`} aria-busy="true" />;
  }

  const rootStyle = {
    "--hud-accent": accent,
    "--hud-accent2": accent2,
    "--hud-glow": intensity.toFixed(3),
  } as CSSProperties;

  return (
    <div
      className={`speed-hud mode-${config.mode} ${preview ? "is-preview" : ""} ${reducedMotion ? "is-reduced" : ""}`}
      style={rootStyle}
      data-mode={config.mode}
      data-source={stageInfo.source}
      data-pack={stageInfo.packId ?? ""}
      data-pose={stageInfo.pose ?? ""}
      data-phase={stageInfo.phase}
      data-band={view.band}
      data-tps={view.tps.toFixed(2)}
      data-target-tps={(snapshot?.totalTps ?? 0).toFixed(2)}
      data-locale={locale}
      data-pinned={config.pin ?? ""}
      data-estimated={snapshot?.estimated ? "1" : "0"}
      data-preview={preview ? "1" : "0"}
      {...DRAG}
    >


      {config.mode === "dashboard" ? (
        <Dashboard reduced={reducedMotion} snapshot={snapshot} speed={view.tps} band={view.band} locale={locale} history={history} t={t} preview={preview} />
      ) : (
        <CharacterStage
          key={choice.pack ? choice.pack.dir + ":" + choice.pack.packVersion : config.customImage ?? "none"}
          choice={choice}
          placeholder={downloadFailed ? t("char.failed") : missingId ? t("char.download") : !scanned || config.customImage ? t("char.loading") : t("char.missing")}
          retry={downloadFailed ? () => { setFailed(null); retry(v=>v+1); } : undefined}
          desiredBand={active && view.band === "idle" ? "cruise" : active ? view.band : "idle"}
          poseOverride={forcedPose}
          intensity={intensity}
          customImage={IS_TAURI ? config.customImage : null}
          frozenTimeSec={freezeSec}
          reducedMotion={reducedMotion}
          t={t}
          onInfo={onStageInfo}
        />
      )}

      {config.mode === "character" && <Wings snapshot={snapshot} reduced={reducedMotion} band={active ? view.band : "idle"} locale={locale} fallback={displayName} history={history} />}
      <MiniToolbar
        config={config}
        pinnedName={pinned ? displayName : ""}
        canPin={canPin}
        onMode={onMode}
        onTogglePin={togglePin}
        t={t}
        dragProps={DRAG}
      />

      {stale && <div className="stale-badge" role="status">{t("badge.stale")}</div>}
      {configError && <div className="hud-error" role="alert">{configError}</div>}
      {preview && config.clickThrough && <div className="passthrough-note">{t("toolbar.passthrough")}</div>}
    </div>
  );
}
