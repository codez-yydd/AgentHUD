import { useEffect, useMemo, useRef, useState } from "react";
import type { CharacterSourceAdapter, PoseBand } from "./types";
import type { CharacterChoice } from "./speedModel";
import { pickAvailablePose } from "./speedModel";
import { characterAdapter, loadSpeedLocalImage } from "./api";
import { IS_TAURI } from "./preview";
import { RigPlayer, type RigPlayerStatus } from "./rig/RigPlayer";
import type { SpeedT } from "./i18n";
import { charDisplayName } from "./stageName";

export interface StageInfo {
  source: "rig" | "empty" | "image";
  packId: string | null;
  pose: string | null;
  phase: "empty" | "loading" | "ready" | "error";
  error: string | null;
}

interface Props {
  choice: CharacterChoice;
  placeholder: string;
  retry?: () => void;
  desiredBand: PoseBand;
  /** 预览 / 测试强制姿势（null = 跟随速度档位）。 */
  poseOverride: string | null;
  intensity: number;
  customImage: string | null;
  frozenTimeSec: number | null;
  reducedMotion: boolean;
  t: SpeedT;
  onInfo: (info: StageInfo) => void;
  adapter?: CharacterSourceAdapter;
}

interface LoadedImage {
  path: string;
  url: string | null;
  error: string | null;
}

export function CharacterStage({
  choice, placeholder, retry,
  desiredBand,
  poseOverride,
  intensity,
  customImage,
  frozenTimeSec,
  reducedMotion,
  t,
  onInfo,
  adapter,
}: Props) {
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const playerRef = useRef<RigPlayer | null>(null);
  const intensityRef = useRef(intensity);
  intensityRef.current = intensity;
  const onInfoRef = useRef(onInfo);
  onInfoRef.current = onInfo;

  const pack = choice.pack;
  const packKey = pack ? pack.id : null;
  const accent = choice.vendor.accent;
  const accent2 = choice.vendor.accent2;

  const desiredPoseKey = useMemo(() => {
    if (!pack) return null;
    if (poseOverride && pack.states.includes(poseOverride)) return poseOverride;
    // A settled zero stays at rest until real output resumes. Never schedule
    // a cheer or a periodic return to the active idle drawing.
    if (!poseOverride && desiredBand === "idle") {
      if (pack.states.includes("sleepy")) return "sleepy";
      if (pack.states.includes("wait")) return "wait";
    }
    // 预览强制姿势仅在它是该包真实存在的姿势 key 时生效（?pose=auto / 非法值 → 跟随速度档）
    const target: PoseBand =
      poseOverride && pack.poses.includes(poseOverride)
        ? (poseOverride as PoseBand)
        : desiredBand;
    return pickAvailablePose(pack.poses, target);
  }, [pack, poseOverride, desiredBand]);

  const [failedKey, setFailedKey] = useState<string | null>(null);
  const [status, setStatus] = useState<RigPlayerStatus>({
    phase: "empty", packId: null, pose: null, error: null, loadMs: null, webgl2: true,
  });
  const [image, setImage] = useState<LoadedImage | null>(null);

  // ===== 本地自选图（静态展示）=====
  useEffect(() => {
    if (!customImage) {
      setImage(null);
      return;
    }
    let cancelled = false;
    setImage({ path: customImage, url: null, error: null });
    loadSpeedLocalImage(customImage)
      .then((url) => {
        if (!cancelled) setImage({ path: customImage, url, error: null });
      })
      .catch((e) => {
        if (!cancelled) setImage({ path: customImage, url: null, error: e instanceof Error ? e.message : String(e) });
      });
    return () => {
      cancelled = true;
    };
  }, [customImage]);

  const usingImage = !!customImage;
  const imageReady = usingImage && image?.path === customImage && !!image.url && !image.error;
  const imageFailed = usingImage && image?.path === customImage && !!image.error;

  const canTryPack = !!pack && packKey !== null && !usingImage && !imageFailed && failedKey !== packKey;

  // ===== WebGL rig 播放器生命周期（按角色包重建；同一包内换姿势不重建）=====
  useEffect(() => {
    if (!canTryPack || !packKey) {
      return;
    }
    const canvas = canvasRef.current;
    if (!canvas) return;
    let cancelled = false;
    const player = new RigPlayer({
      canvas,
      motion: pack?.motion,
      reducedMotion,
      frozenTimeSec,
      onStatus: (st) => {
        if (cancelled) return;
        setStatus(st);
        if (st.phase === "error" && !playerRef.current?.getState()) {
          // 尚未提交过任何完整帧 → 该包不可用，显示加载错误
          setFailedKey(packKey);
        }
      },
    });
    if (!player.webgl2Available) {
      setFailedKey(packKey);
      return;
    }
    player.setAdapter(adapter ?? characterAdapter());
    player.setIntensity(intensityRef.current);
    playerRef.current = player;
    player.start();
    return () => {
      cancelled = true;
      player.dispose();
      if (playerRef.current === player) playerRef.current = null;
    };
    // canTryPack 由 packKey/failed/usingImage 推导；reducedMotion 中途变化用下方 effect 同步
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [canTryPack, packKey, usingImage, imageFailed, adapter]);

  // 播放器参数：强度 / 冻结时钟 / 减少动态
  useEffect(() => {
    playerRef.current?.setIntensity(intensity);
  }, [intensity]);
  useEffect(() => {
    playerRef.current?.setFrozenTime(frozenTimeSec);
  }, [frozenTimeSec]);
  useEffect(() => {
    playerRef.current?.setReducedMotion(reducedMotion);
  }, [reducedMotion]);

  // 浏览器预览 / 截图验证钩子（Tauri 生产环境不挂载）：冻结动画时钟并取当前帧。
  useEffect(() => {
    if (IS_TAURI) return;
    const w = window as unknown as {
      __speedHudTest?: {
        setFrozenTime: (sec: number | null) => void;
        getState: () => ReturnType<RigPlayer["getState"]>;
        getCanvasDataUrl: () => string | null;
      };
    };
    w.__speedHudTest = {
      setFrozenTime: (sec) => playerRef.current?.setFrozenTime(sec),
      getState: () => playerRef.current?.getState() ?? null,
      getCanvasDataUrl: () => canvasRef.current?.toDataURL("image/png") ?? null,
    };
    return () => {
      delete w.__speedHudTest;
    };
  }, []);

  // 姿势切换：只改目标；RigPlayer 在新 rig+atlas 全部就绪后原子提交
  useEffect(() => {
    const player = playerRef.current;
    if (!player || !pack || !desiredPoseKey || failedKey === pack.id) return;
    void player.setPose(pack.id, desiredPoseKey);
  }, [pack, desiredPoseKey, failedKey, canTryPack, packKey]);

  // 新包开始尝试时清掉旧状态
  useEffect(() => {
    setStatus({ phase: "empty", packId: null, pose: null, error: null, loadMs: null, webgl2: true });
  }, [packKey, usingImage]);

  const effectiveSource: StageInfo["source"] = imageReady
    ? "image"
    : canTryPack && (status.phase === "loading" || status.phase === "ready")
      ? "rig"
      : "empty";
  const effectivePhase: StageInfo["phase"] = imageReady
    ? "ready"
    : canTryPack && status.phase !== "empty"
      ? status.phase
      : "empty";

  useEffect(() => {
    onInfoRef.current({
      source: effectiveSource,
      packId: packKey,
      pose: effectiveSource === "rig" ? desiredPoseKey : null,
      phase: effectivePhase,
      error: failedKey === packKey ? status.error : imageFailed ? image.error : null,
    });
  }, [effectiveSource, packKey, desiredPoseKey, effectivePhase, failedKey, status.error, imageFailed, image?.error]);

  const glow = Math.min(1, Math.max(0, intensity));
  const stageStyle = {
    "--char-accent": accent,
    "--char-accent2": accent2,
    "--char-glow": glow.toFixed(3),
  } as React.CSSProperties;

  const showLoading = effectiveSource === "rig" && status.phase === "loading" && !playerRef.current?.getState();
  return (
    <div
      className={`char-stage ${reducedMotion ? "is-reduced" : ""}`}
      data-source={effectiveSource}
      data-pack={packKey ?? ""}
      data-pose={effectiveSource === "rig" ? desiredPoseKey ?? "" : ""}
      data-phase={effectivePhase}
      style={stageStyle}
      data-tauri-drag-region=""
    >
      {imageReady ? (
        <img className="char-stage__image" src={image!.url!} alt={t("char.portrait")} draggable={false} />
      ) : canTryPack ? (
        <div className="char-stage__rig" data-tauri-drag-region="">
          <canvas ref={canvasRef} className="char-stage__canvas" aria-label={charDisplayName(pack, choice.vendor, "zh")} />
          {showLoading && (
            <div className="char-stage__loading">
              <span className="spinner" aria-hidden="true" />
              <span>{t("char.loading")}</span>
            </div>
          )}
        </div>
      ) : (
        <div className="char-stage__notice" data-tauri-drag-region="">
          {imageFailed || failedKey === pack?.id ? t("char.error") : placeholder}
          {retry && <button onClick={retry}>{t("char.retry")}</button>}
        </div>
      )}

    </div>
  );
}
