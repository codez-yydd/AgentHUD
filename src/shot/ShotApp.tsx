import {
  Fragment,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type MouseEvent as ReactMouseEvent,
  type PointerEvent as ReactPointerEvent,
  type ReactElement,
} from "react";
import { flushSync } from "react-dom";
import { translateText } from "../dashboard/islandSettings/wset/settingsApi";
import { IS_TAURI } from "../island/api";
import { IS_MAC, IS_WINDOWS, shortcutParts, shortcutText } from "../shortcuts";
import {
  activateShotScreen,
  closeShot as closeShotWindow,
  copyShot,
  copyShotBitmap,
  copyText,
  ensureFfmpeg,
  ffmpegStatus,
  getCursorScreen,
  getSessionImage,
  getShotSession,
  getShotSettings,
  getShotWindows,
  ocrShot,
  onFfmpegDownload,
  onRecordError,
  pinShot,
  qrShot,
  recordAudioDevices,
  saveShot,
  saveShotAs,
  markPainted,
  scrollShot,
  setShotSettings,
  shotReady,
  startRecord,
} from "./api";
import type {
  AudioDevice,
  FfmpegDownloadProgress,
  OcrResult,
  QrResult,
  ShotRect,
  ShotSession,
  ShotSettings,
  ShotWindow,
} from "./types";

type Tool =
  | "cursor"
  | "rect"
  | "ellipse"
  | "arrow"
  | "pen"
  | "marker"
  | "text"
  | "number"
  | "mosaic"
  | "blur";

interface Point {
  x: number;
  y: number;
}

function containsPoint(rect: ShotRect, point: Point) {
  return point.x >= rect.x && point.x < rect.x + rect.width &&
    point.y >= rect.y && point.y < rect.y + rect.height;
}

interface BaseOp {
  color: string;
  width: number;
}

type Op =
  | (BaseOp & { type: "rect"; x: number; y: number; w: number; h: number })
  | (BaseOp & { type: "ellipse"; x: number; y: number; w: number; h: number })
  | (BaseOp & { type: "arrow"; x1: number; y1: number; x2: number; y2: number })
  | (BaseOp & { type: "pen"; points: number[] })
  | (BaseOp & { type: "marker"; points: number[] })
  | (BaseOp & { type: "text"; x: number; y: number; text: string; size: number })
  | (BaseOp & { type: "number"; x: number; y: number; n: number; size: number })
  | (BaseOp & { type: "mosaic"; x: number; y: number; w: number; h: number })
  | (BaseOp & { type: "blur"; x: number; y: number; w: number; h: number });

interface Size {
  w: number;
  h: number;
}

interface Context {
  backdrop: string;
  width: number;
  height: number;
}

interface DisplayRect {
  left: number;
  top: number;
  width: number;
  height: number;
  scale: number;
}

interface SelectDrag {
  mode: "new" | "move" | "resize";
  pointerId: number;
  handle: string;
  start: Point;
  origin: ShotRect;
  previous: ShotRect | null;
}

interface DrawDrag {
  start: Point;
  points: number[];
}

type ShotTranslation =
  | { state: "loading" }
  | { state: "ready"; text: string }
  | { state: "error"; message: string };

type OcrModal = { kind: "ocr"; result: OcrResult; translation?: ShotTranslation };

const COLORS = ["#ffffff", "#ff5d6c", "#ffb84d", "#56d98b", "#6ea8ff", "#c79bff", "#ff7ad9"];
const WIDTHS = [2, 4, 6, 9];
const TOOL_META: { key: Tool; label: string; hotkey: string }[] = [
  { key: "cursor", label: "选择", hotkey: "V" },
  { key: "rect", label: "矩形", hotkey: "R" },
  { key: "ellipse", label: "椭圆", hotkey: "O" },
  { key: "arrow", label: "箭头", hotkey: "A" },
  { key: "pen", label: "画笔", hotkey: "P" },
  { key: "marker", label: "高亮", hotkey: "H" },
  { key: "text", label: "文字", hotkey: "T" },
  { key: "number", label: "序号", hotkey: "N" },
  { key: "mosaic", label: "马赛克", hotkey: "M" },
  { key: "blur", label: "模糊", hotkey: "B" },
];

const HANDLES = [
  ["nw", 0, 0],
  ["n", 50, 0],
  ["ne", 100, 0],
  ["e", 100, 50],
  ["se", 100, 100],
  ["s", 50, 100],
  ["sw", 0, 100],
  ["w", 0, 50],
] as const;

function clamp(value: number, min: number, max: number) {
  return Math.max(min, Math.min(max, value));
}

function normRect(rect: ShotRect): ShotRect {
  const x = Math.min(rect.x, rect.x + rect.width);
  const y = Math.min(rect.y, rect.y + rect.height);
  return { x, y, width: Math.abs(rect.width), height: Math.abs(rect.height) };
}

function displaySize(rect: ShotRect): Size {
  return { w: Math.max(1, Math.round(rect.width)), h: Math.max(1, Math.round(rect.height)) };
}

function useViewport() {
  const [size, setSize] = useState({ width: window.innerWidth, height: window.innerHeight });
  useEffect(() => {
    const onResize = () => setSize({ width: window.innerWidth, height: window.innerHeight });
    window.addEventListener("resize", onResize);
    return () => window.removeEventListener("resize", onResize);
  }, []);
  return size;
}

function loadImage(src: string): Promise<HTMLImageElement> {
  return new Promise((resolve, reject) => {
    const image = new Image();
    image.onload = () => resolve(image);
    image.onerror = () => reject(new Error("截图图片加载失败"));
    image.src = src;
  });
}

function waitForFrame(): Promise<void> {
  return new Promise((resolve) => {
    let frame = 0;
    const done = () => {
      window.cancelAnimationFrame(frame);
      window.clearTimeout(timeout);
      resolve();
    };
    const timeout = window.setTimeout(done, 120);
    frame = window.requestAnimationFrame(() => {
      frame = window.requestAnimationFrame(done);
    });
  });
}

/** 画布 PNG 异步编码：toBlob 走浏览器的异步编码线程，大图不再像
 *  toDataURL 那样同步阻塞主线程数百毫秒（4K 截图复制卡顿的主因之一）。 */
async function canvasToPngBytes(canvas: HTMLCanvasElement): Promise<Uint8Array> {
  const blob = await new Promise<Blob | null>((resolve) =>
    canvas.toBlob(resolve, "image/png")
  );
  if (!blob) throw new Error("画布编码失败");
  return new Uint8Array(await blob.arrayBuffer());
}

/** PNG 字节转 data URL：FileReader 异步转换，给保存 / 贴图等仍以
 *  data URL 为入参的命令复用，同样不在主线程拼大字符串。 */
function pngBytesToDataUrl(bytes: Uint8Array): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result));
    reader.onerror = () => reject(new Error("图片转码失败"));
    reader.readAsDataURL(new Blob([bytes], { type: "image/png" }));
  });
}

function playTone() {
  try {
    const AudioCtor = window.AudioContext;
    if (!AudioCtor) return;
    const ctx = new AudioCtor();
    const osc = ctx.createOscillator();
    const gain = ctx.createGain();
    osc.type = "sine";
    osc.frequency.value = 880;
    gain.gain.setValueAtTime(0.0001, ctx.currentTime);
    gain.gain.exponentialRampToValueAtTime(0.06, ctx.currentTime + 0.012);
    gain.gain.exponentialRampToValueAtTime(0.0001, ctx.currentTime + 0.11);
    osc.connect(gain).connect(ctx.destination);
    osc.start();
    osc.stop(ctx.currentTime + 0.12);
    window.setTimeout(() => void ctx.close(), 260);
  } catch {
    /* 音频不可用时静默 */
  }
}

export default function ShotApp() {
  const viewport = useViewport();
  const [session, setSession] = useState<ShotSession | null>(null);
  const [phase, setPhase] = useState<"loading" | "select" | "edit">("loading");
  const [tab, setTab] = useState<"shot" | "scroll" | "record">("shot");
  const [windows, setWindows] = useState<ShotWindow[]>([]);
  const [hoverWindow, setHoverWindow] = useState<ShotWindow | null>(null);
  const [selection, setSelection] = useState<ShotRect | null>(null);
  const [context, setContext] = useState<Context | null>(null);
  const [origin, setOrigin] = useState<ShotRect | null>(null);
  const [baseImage, setBaseImage] = useState("");
  const [baseSize, setBaseSize] = useState<Size>({ w: 0, h: 0 });
  const [tool, setTool] = useState<Tool>("cursor");
  const [color, setColor] = useState(COLORS[1]);
  const [stroke, setStroke] = useState(WIDTHS[1]);
  const [ops, setOps] = useState<Op[]>([]);
  const [redo, setRedo] = useState<Op[]>([]);
  const [draft, setDraft] = useState<Op | null>(null);
  const [textInput, setTextInput] = useState<{ x: number; y: number; value: string } | null>(null);
  const [toast, setToast] = useState("");
  const [busy, setBusy] = useState("");
  const [modal, setModal] = useState<
    OcrModal | { kind: "qr"; result: QrResult } | null
  >(null);
  const ocrRequest = useRef<AbortController | null>(null);
  const [settings, setSettings] = useState<ShotSettings | null>(null);
  const [historyNote, setHistoryNote] = useState("");
  // 录屏设置：格式与鼠标指针，选完区域后直接在截图条里调
  const [recFormat, setRecFormat] = useState<"mp4" | "gif">(IS_MAC ? "mp4" : "gif");
  const [recCursor, setRecCursor] = useState(true);
  // Windows MP4 的麦克风：开关与设备持久化在 ShotSettings，设备列表按需拉取
  const [micEnabled, setMicEnabled] = useState(false);
  const [micDevice, setMicDevice] = useState("");
  /** null = 还没拉过设备 */
  const [audioDevices, setAudioDevices] = useState<AudioDevice[] | null>(null);
  /** null = 还没查过；false = 未就位（显示下载引导） */
  const [ffmpegReady, setFfmpegReady] = useState<boolean | null>(null);
  const [ffmpegProgress, setFfmpegProgress] = useState<FfmpegDownloadProgress | null>(null);
  // 录屏 3 秒倒计时：3/2/1 数字阶段结束后立即调 startRecord（后端把覆盖层
  // 窗口缩成 1×1 挪出屏幕，见后端 park_overlay_for_record）。数字消失后遮罩
  // 与选区保持原样显示，直到后端把窗口缩走——屏幕从「遮罩选区」一次性切回
  // 「桌面 + 录制条」，中间没有任何深色/黑色过渡段（早先的旧方案先隐藏内容
  // 再等 200ms，露出的只是窗口深色底，反而造成录制前黑 200ms，已删除）。
  // ref 守卫重入（快捷键/按钮在倒计时中重复触发直接忽略），timer 句柄供
  // ESC 取消。
  const [recCountdown, setRecCountdown] = useState<number | null>(null);
  const recCountdownRef = useRef(false);
  const recCountdownTimerRef = useRef<number | null>(null);
  // 「开始录制」已触发（点下按钮进入倒计时起保持 true）：设置卡从此保持
  // 隐藏。倒计时数字消失时 setRecCountdown(null) 解除倒计时锁，若无此标记
  // 设置卡会闪现一帧、随即被后端缩窗挪走（表现为一闪而过）。失败回滚
  // （doStartRecord catch）与 Esc 取消倒计时（cancelRecCountdown）时复位
  // 让设置卡回来；成功后保持 true——覆盖层窗口随即被后端挪走无需恢复，
  // 下次截图整页重载（navigate）时组件重挂自然复位。
  const [recStarting, setRecStarting] = useState(false);
  // 倒计时启动时锁定的选区与麦克风参数，供 Enter/空格跳过时直接取用
  const recStartRef = useRef<{ rect: ShotRect; micName: string | null } | null>(null);
  // 框选拖拽进行中（新建 / 移动 / 缩放）：录屏设置卡借此在拖选时让位隐藏，
  // 不挡手、松手即回
  const [selectDragging, setSelectDragging] = useState(false);


  const stageRef = useRef<HTMLDivElement | null>(null);
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const baseImgRef = useRef<HTMLImageElement | null>(null);
  const screenImgRef = useRef<HTMLImageElement | null>(null);
  const selectDragRef = useRef<SelectDrag | null>(null);
  const selectionLockedRef = useRef(false);
  const switchingScreenRef = useRef(false);
  const screenUrlsRef = useRef(new Map<number, string>());
  const selectionMovedRef = useRef(false);
  const drawDragRef = useRef<DrawDrag | null>(null);
  const draftRef = useRef<Op | null>(null);
  const toastTimerRef = useRef<number | null>(null);
  const cancelTextRef = useRef(false);
  const blobUrlsRef = useRef<string[]>([]);

  const makeImageUrl = useCallback((bytes: ArrayBuffer) => {
    const url = URL.createObjectURL(new Blob([bytes], { type: "image/png" }));
    blobUrlsRef.current.push(url);
    return url;
  }, []);

  useEffect(() => {
    return () => {
      blobUrlsRef.current.forEach((url) => URL.revokeObjectURL(url));
      blobUrlsRef.current = [];
    };
  }, []);

  const showToast = useCallback((message: string, ms = 1800) => {
    setToast(message);
    if (toastTimerRef.current) window.clearTimeout(toastTimerRef.current);
    toastTimerRef.current = window.setTimeout(() => setToast(""), ms);
  }, []);

  useEffect(() => {
    return () => {
      if (toastTimerRef.current) window.clearTimeout(toastTimerRef.current);
      // 覆盖层关闭/重挂载时停掉录屏倒计时，避免残留 timer 空跑
      if (recCountdownTimerRef.current) window.clearTimeout(recCountdownTimerRef.current);
    };
  }, []);

  useEffect(() => {
    void getShotSettings()
      .then((next) => {
        setSettings(next);
        setMicEnabled(next.micEnabled);
        setMicDevice(next.micDevice);
      })
      .catch(() => {});
  }, []);

  // 录屏中途失败：录制窗收起后把原因提示在覆盖层里。
  useEffect(
    () =>
      onRecordError((message) => {
        setBusy("");
        // 后端失败路径会把覆盖层窗口放回屏幕；覆盖层内容全程未隐藏，
        // 无需恢复显示，错误 toast 直接可见。同时解除「开始录制已触发」
        // 标记，录制设置卡恢复显示供用户重试
        setRecStarting(false);
        showToast(message, 5200);
      }),
    [showToast]
  );

  // Windows MP4 依赖 ffmpeg：进录屏标签时查一次就位状态（决定是否显示下载引导）
  useEffect(() => {
    if (!IS_WINDOWS || tab !== "record" || ffmpegReady !== null) return;
    void ffmpegStatus()
      .then((status) => setFfmpegReady(status.ready))
      .catch(() => setFfmpegReady(false));
  }, [tab, ffmpegReady]);

  // 拉取麦克风设备列表：开了麦克风开关再拉（枚举要跑一次 ffmpeg 子进程，
  // 没必要在切标签时抢跑）。保存过的设备失效时回落到第一个可用设备。
  // 失败与「无设备」是两回事：失败（多为 ffmpeg 未就位）保持 audioDevices
  // 为 null，空列表才是「这台机器没有麦克风」。
  const loadAudioDevices = useCallback(async () => {
    try {
      const devices = await recordAudioDevices();
      setAudioDevices(devices);
      setFfmpegReady(true);
      setMicDevice((current) =>
        current && devices.some((device) => device.name === current || device.label === current)
          ? current
          : (devices[0]?.name ?? "")
      );
    } catch (error) {
      // 后端在这里给的就是中文错误（ffmpeg 未就位）
      setFfmpegReady(false);
      showToast(String(error), 4200);
    }
  }, [showToast]);

  useEffect(() => {
    if (!IS_WINDOWS || tab !== "record" || recFormat !== "mp4" || !micEnabled) return;
    if (audioDevices !== null || ffmpegReady === false) return;
    void loadAudioDevices();
  }, [tab, recFormat, micEnabled, audioDevices, ffmpegReady, loadAudioDevices]);

  // 麦克风开关 / 设备选择 → 持久化到 ShotSettings（老配置自动补默认值）
  const updateMicSettings = useCallback((enabled: boolean, device: string) => {
    setMicEnabled(enabled);
    setMicDevice(device);
    setSettings((current) => {
      if (!current) return current;
      const next = { ...current, micEnabled: enabled, micDevice: device };
      void setShotSettings(next).catch(() => {});
      return next;
    });
  }, []);

  // 枚举结果一个设备都没有时自动关闭麦克风开关：与其录出「以为有声实际
  // 静默」的视频，不如明确回落为无声并在界面说明（空设备名不持久化）。
  useEffect(() => {
    if (audioDevices !== null && audioDevices.length === 0 && micEnabled) {
      updateMicSettings(false, "");
    }
  }, [audioDevices, micEnabled, updateMicSettings]);

  // 首次使用 MP4：下载 ffmpeg（下载到程序目录 bin\，进度就地展示）
  const downloadFfmpeg = useCallback(() => {
    setFfmpegProgress({
      stage: "download",
      sourceIndex: 1,
      sourceTotal: 2,
      downloaded: 0,
      total: null,
      message: "正在连接下载源…",
    });
    void ensureFfmpeg()
      .then(() => {
        setFfmpegReady(true);
        setAudioDevices(null);
        void loadAudioDevices();
      })
      .catch((error) => {
        setFfmpegProgress(null);
        showToast(String(error), 5200);
      });
  }, [loadAudioDevices, showToast]);

  useEffect(
    () =>
      onFfmpegDownload((progress) => {
        setFfmpegProgress(progress);
        if (progress.stage === "done") {
          showToast("ffmpeg 已就绪，可以录制 MP4 了", 2600);
          window.setTimeout(() => setFfmpegProgress(null), 900);
        }
      }),
    [showToast]
  );

  const idFromUrl = useMemo(() => {
    const id = Number(new URLSearchParams(window.location.search).get("id"));
    return Number.isFinite(id) && id > 0 ? id : IS_TAURI ? 0 : 1;
  }, []);

  useEffect(() => {
    let dead = false;
    // ?warm=1：HUD 截图页预热的空窗口，等真正的截图会话再导航过来
    if (new URLSearchParams(window.location.search).get("warm") === "1") {
      return () => {
        dead = true;
      };
    }
    void (async () => {
      try {
        if (!idFromUrl) throw new Error("截图会话参数缺失");
        const next = await getShotSession(idFromUrl);
        const bytes = await getSessionImage(idFromUrl);
        if (dead) return;
        const imageUrl = makeImageUrl(bytes);
        if (next.followCursor) screenUrlsRef.current.set(next.monitor.index, imageUrl);
        const hydrated = { ...next, image: imageUrl, backdrop: imageUrl };
        setSession(hydrated);
        setContext({
          backdrop: imageUrl,
          width: next.width,
          height: next.height,
        });
        if (next.mode === "edit") {
          await beginEdit(imageUrl, next.origin, imageUrl);
          if (!IS_TAURI && new URLSearchParams(window.location.search).get("annotate") === "1") {
            setOps([
              { type: "rect", x: 438, y: 270, w: 672, h: 150, color: "#6ea8ff", width: 4 },
              { type: "number", x: 1182, y: 504, n: 1, size: 28, color: "#ff5d6c", width: 4 },
              { type: "text", x: 1216, y: 504, text: "重点看这里", size: 22, color: "#ffffff", width: 4 },
              { type: "arrow", x1: 1170, y1: 490, x2: 1120, y2: 428, color: "#c79bff", width: 4 },
              { type: "marker", points: [466, 391, 520, 390, 575, 392], color: "#ffb84d", width: 5 },
              { type: "text", x: 597, y: 391, text: "一键截图", size: 21, color: "#a06a00", width: 4 },
            ]);
          }
        } else {
          setTab(next.mode === "scroll" ? "scroll" : next.mode === "record" ? "record" : "shot");
          setPhase("select");
          if (!IS_TAURI && new URLSearchParams(window.location.search).get("select") === "1") {
            setSelection({ x: 420, y: 250, width: 1000, height: 560 });
          }
        }
      } catch (error) {
        if (!dead) {
          console.error("加载截图失败", error);
          void closeShot();
        }
      }
    })();
    return () => {
      dead = true;
    };
    // BEGIN 只在窗口创建时执行一次；beginEdit 是稳定纯函数式的状态写入。
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [idFromUrl]);

  const initialFrameRef = useRef(false);
  useEffect(() => {
    if (!idFromUrl || phase === "loading" || initialFrameRef.current) return;
    let dead = false;
    void (async () => {
      try {
        const backdrop = stageRef.current?.querySelector<HTMLImageElement>(
          ".shot-freeze, .shot-backdrop"
        );
        if (!backdrop) throw new Error("截图画面未挂载");
        await backdrop.decode();
        // 隐藏的 WebView 可能挂起动画帧。此时至少等 DOM 提交和图片解码完成。
        await waitForFrame();
        if (dead) return;
        await shotReady(idFromUrl);
        initialFrameRef.current = true;
        if (IS_TAURI) {
          window.requestAnimationFrame(() => void markPainted(idFromUrl).catch(() => {}));
        }
        if (settings?.playSound) playTone();
      } catch (error) {
        if (!dead) {
          console.error("显示截图失败", error);
          void closeShot();
        }
      }
    })();
    return () => {
      dead = true;
    };
    // 只在截图界面首次显示时读取音效设置。
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [idFromUrl, phase]);

  const sessionId = session?.id ?? 0;
  const monitorIndex = session?.monitor.index;

  useLayoutEffect(() => {
    selectionLockedRef.current = selection !== null;
  }, [selection]);

  useEffect(() => {
    if (!IS_TAURI || phase !== "select" || !session?.followCursor || selection || busy) return;
    let dead = false;
    let timer = 0;
    const canSwitch = () =>
      !dead && initialFrameRef.current && !selectDragRef.current &&
      !selectionLockedRef.current && !switchingScreenRef.current;

    const followCursor = async () => {
      try {
        if (!canSwitch()) return;
        const screen = await getCursorScreen(session.id);
        if (!screen || !canSwitch()) return;
        const index = screen.monitor.index;
        let image = screenUrlsRef.current.get(index);
        if (!image) {
          const bytes = await getSessionImage(session.id, index);
          if (dead) return;
          image = makeImageUrl(bytes);
          const backdrop = new Image();
          backdrop.src = image;
          await backdrop.decode();
          screenUrlsRef.current.set(index, image);
        }
        const stage = stageRef.current;
        if (!stage || !canSwitch()) return;
        switchingScreenRef.current = true;
        // 移动透明覆盖层时先让两块屏幕显示各自的桌面，避免把旧屏画面带到新屏。
        stage.style.visibility = "hidden";
        try {
          await waitForFrame();
          if (dead || !(await activateShotScreen(session.id, index))) return;
          const imageUrl = image;
          flushSync(() => {
            setSession({ ...session, ...screen, image: imageUrl, backdrop: imageUrl });
            setContext({ backdrop: imageUrl, width: screen.width, height: screen.height });
            setHoverWindow(null);
            setWindows([]);
          });
          await screenImgRef.current?.decode();
        } finally {
          stage.style.visibility = "";
          switchingScreenRef.current = false;
        }
      } catch (error) {
        // 复用的 WebView 在退出后会继续存活，后端会话失效时停止轮询。
        dead = true;
        if (!String(error).includes("截图会话已失效")) console.error("切换截图屏幕失败", error);
      } finally {
        if (!dead) timer = window.setTimeout(() => void followCursor(), 75);
      }
    };
    void followCursor();
    return () => {
      dead = true;
      window.clearTimeout(timer);
    };
  }, [busy, makeImageUrl, phase, selection, session]);

  // 窗口列表用于悬停高亮 / 单击选窗；切模式时刷新一次。
  useEffect(() => {
    if (phase !== "select" || !sessionId) {
      setWindows([]);
      setHoverWindow(null);
      return;
    }
    let dead = false;
    void getShotWindows(sessionId)
      .then((list) => {
        if (!dead) setWindows(list);
      })
      .catch(() => {
        if (!dead) setWindows([]);
      });
    return () => {
      dead = true;
    };
  }, [phase, sessionId, monitorIndex]);

  useEffect(() => {
    if (selection) setHoverWindow(null);
  }, [selection]);

  async function beginEdit(image: string, nextOrigin: ShotRect | null, backdrop?: string) {
    const img = await loadImage(image);
    baseImgRef.current = img;
    setBaseImage(image);
    setBaseSize({ w: img.naturalWidth, h: img.naturalHeight });
    setOrigin(nextOrigin);
    setOps([]);
    setRedo([]);
    setDraft(null);
    setTextInput(null);
    setTool("rect");
    if (backdrop) {
      setContext((current) =>
        current ? { ...current, backdrop } : { backdrop, width: img.naturalWidth, height: img.naturalHeight }
      );
    }
    setPhase("edit");
  }

  const inlineSelection = phase === "select" && tab === "shot" ? selection : null;
  const selectScale = session ? viewport.width / Math.max(1, session.width) : 1;
  const imageSize = inlineSelection ? displaySize(inlineSelection) : baseSize;
  const display = useMemo<DisplayRect | null>(() => {
    if (inlineSelection) {
      return {
        left: inlineSelection.x * selectScale,
        top: inlineSelection.y * selectScale,
        width: inlineSelection.width * selectScale,
        height: inlineSelection.height * selectScale,
        scale: selectScale,
      };
    }
    if (!context || baseSize.w <= 0 || baseSize.h <= 0) return null;
    if (origin) {
      const scale = viewport.width / Math.max(1, context.width);
      return {
        left: origin.x * scale,
        top: origin.y * scale,
        width: baseSize.w * scale,
        height: baseSize.h * scale,
        scale,
      };
    }
    const maxW = Math.max(320, viewport.width - 150);
    const maxH = Math.max(220, viewport.height - 170);
    const scale = Math.min(maxW / baseSize.w, maxH / baseSize.h, 1);
    return {
      left: (viewport.width - baseSize.w * scale) / 2,
      top: (viewport.height - baseSize.h * scale) / 2,
      width: baseSize.w * scale,
      height: baseSize.h * scale,
      scale,
    };
  }, [baseSize, context, inlineSelection, origin, selectScale, viewport.height, viewport.width]);

  const selectionCss = useMemo(() => {
    if (!selection) return null;
    const rect = normRect(selection);
    return {
      left: rect.x * selectScale,
      top: rect.y * selectScale,
      width: rect.width * selectScale,
      height: rect.height * selectScale,
      rect,
    };
  }, [selection, selectScale]);

  const hoverCss = useMemo(() => {
    if (!hoverWindow || selection) return null;
    return {
      left: hoverWindow.x * selectScale,
      top: hoverWindow.y * selectScale,
      width: hoverWindow.width * selectScale,
      height: hoverWindow.height * selectScale,
    };
  }, [hoverWindow, selectScale, selection]);

  const redraw = useCallback(() => {
    const canvas = canvasRef.current;
    const image = inlineSelection ? screenImgRef.current : baseImgRef.current;
    if (!canvas || !image || !display) return;
    const ctx = canvas.getContext("2d");
    if (!ctx) return;
    ctx.clearRect(0, 0, canvas.width, canvas.height);
    if (inlineSelection) {
      ctx.drawImage(
        image,
        Math.round(inlineSelection.x), Math.round(inlineSelection.y),
        canvas.width, canvas.height,
        0, 0, canvas.width, canvas.height
      );
    } else {
      ctx.drawImage(image, 0, 0, canvas.width, canvas.height);
    }
    const unit = 1 / Math.max(0.05, display.scale);
    for (const op of ops) drawOp(ctx, op, unit);
    // 拖动中的草稿用快模式（大选区逐帧做真模糊太慢），松手后再出精细结果。
    if (draft) drawOp(ctx, draft, unit, true);
  }, [display, draft, inlineSelection, ops]);

  useLayoutEffect(() => {
    redraw();
  }, [redraw, baseImage, imageSize.w, imageSize.h, selectDragging]);

  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      const focused = document.activeElement;
      const typing =
        focused instanceof HTMLInputElement ||
        focused instanceof HTMLTextAreaElement ||
        (focused instanceof HTMLElement && focused.isContentEditable);
      if (event.key === "Escape") {
        event.preventDefault();
        if (modal) {
          setModal(null);
          return;
        }
        if (typing) {
          setTextInput(null);
          (focused as HTMLElement).blur();
          return;
        }
        // 录屏倒计时中 Esc = 取消录制并回到框选态（选区保留，不退出截图）
        if (recCountdownRef.current) {
          cancelRecCountdown();
          return;
        }
        void closeShot();
        return;
      }
      if (typing || modal) return;
      // 录屏倒计时中 Enter/空格 = 跳过剩余等待立即开录；其余快捷键照旧忽略：
      // 既防 Ctrl+Shift+G 重入，也避免滚动快捷键在录制即将开始时又改动选区
      if (recCountdownRef.current) {
        if (event.key === "Enter" || event.key === " ") {
          event.preventDefault();
          skipRecCountdown();
        }
        return;
      }
      if (
        inlineSelection &&
        event.key === "Enter" &&
        !selectDragRef.current &&
        !(focused instanceof HTMLButtonElement)
      ) {
        event.preventDefault();
        void finishCopy();
        return;
      }
      if (
        phase === "select" &&
        (event.ctrlKey || event.metaKey) &&
        event.shiftKey &&
        event.key.toLowerCase() === "r" &&
        selection
      ) {
        event.preventDefault();
        void finishScroll();
        return;
      }
      if (
        phase === "select" &&
        (event.ctrlKey || event.metaKey) &&
        event.shiftKey &&
        event.key.toLowerCase() === "g" &&
        selection
      ) {
        event.preventDefault();
        void finishRecord();
        return;
      }
      if (
        phase === "select" && !inlineSelection &&
        (event.ctrlKey || event.metaKey) &&
        !event.shiftKey &&
        event.key.toLowerCase() === "c" &&
        selection
      ) {
        event.preventDefault();
        void finishCopy();
        return;
      }
      if (
        phase === "select" && !inlineSelection &&
        (event.ctrlKey || event.metaKey) &&
        !event.shiftKey &&
        event.key.toLowerCase() === "s" &&
        selection
      ) {
        event.preventDefault();
        void finishSaveAs();
        return;
      }
      if (phase !== "edit" && !inlineSelection) return;
      if (selectDragRef.current) return;
      if (event.key === "Backspace") {
        event.preventDefault();
        reselect();
        return;
      }
      if (
        (event.ctrlKey || event.metaKey) &&
        event.shiftKey &&
        event.key.toLowerCase() === "s"
      ) {
        event.preventDefault();
        void finishSaveAs();
        return;
      }
      if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === "z") {
        event.preventDefault();
        if (event.shiftKey) redoStep();
        else undoStep();
        return;
      }
      if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === "y") {
        event.preventDefault();
        redoStep();
        return;
      }
      if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === "c") {
        event.preventDefault();
        void finishCopy();
        return;
      }
      if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === "s") {
        event.preventDefault();
        void finishSave();
        return;
      }
      if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === "p") {
        event.preventDefault();
        void finishPin();
        return;
      }
      if ((event.ctrlKey || event.metaKey) && event.shiftKey && event.key.toLowerCase() === "o") {
        event.preventDefault();
        void runOcr();
        return;
      }
      if ((event.ctrlKey || event.metaKey) && event.shiftKey && event.key.toLowerCase() === "t") {
        event.preventDefault();
        void runOcr(true);
        return;
      }
      if ((event.ctrlKey || event.metaKey) && event.shiftKey && event.key.toLowerCase() === "q") {
        event.preventDefault();
        void runQr();
        return;
      }
      const meta = TOOL_META.find((t) => t.hotkey.toLowerCase() === event.key.toLowerCase());
      if (meta) setTool(meta.key);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [modal, phase, selection, inlineSelection, settings, ops, busy, redraw]);

  const stagePoint = (event: ReactMouseEvent): Point => {
    const stage = stageRef.current;
    if (!stage) return { x: 0, y: 0 };
    const rect = stage.getBoundingClientRect();
    return { x: event.clientX - rect.left, y: event.clientY - rect.top };
  };

  const selectPoint = (event: ReactMouseEvent): Point => {
    const point = stagePoint(event);
    return {
      x: clamp(point.x / Math.max(0.01, selectScale), 0, session?.width ?? 0),
      y: clamp(point.y / Math.max(0.01, selectScale), 0, session?.height ?? 0),
    };
  };

  /** 命中测试：窗口列表是从最前面到最后面，第一个包含该点的就是目标窗口。 */
  const windowAt = (point: Point): ShotWindow | null => {
    for (const win of windows) {
      if (
        point.x >= win.x &&
        point.x <= win.x + win.width &&
        point.y >= win.y &&
        point.y <= win.y + win.height
      ) {
        return win;
      }
    }
    return null;
  };

  /** 悬停命中：优先光标下的窗口；没有窗口时把整块屏幕当成一个目标。 */
  const hoverAt = (point: Point): ShotWindow | null => {
    const hit = windowAt(point);
    if (hit) return hit;
    if (!session) return null;
    return {
      x: 0,
      y: 0,
      width: session.width,
      height: session.height,
      app: "整个屏幕",
      title: "",
    };
  };

  const isFullScreenSelection = (rect: ShotRect) =>
    Boolean(session && rect.width >= session.width - 2 && rect.height >= session.height - 2);

  /** 根据当前拖拽状态算出选区（移动/缩放/新建三种）。 */
  const rectForDrag = (drag: SelectDrag, point: Point): ShotRect => {
    if (!session) return { x: 0, y: 0, width: 0, height: 0 };
    if (drag.mode === "new") {
      return normRect({
        x: drag.start.x,
        y: drag.start.y,
        width: point.x - drag.start.x,
        height: point.y - drag.start.y,
      });
    }
    if (drag.mode === "move") {
      const dx = point.x - drag.start.x;
      const dy = point.y - drag.start.y;
      const width = drag.origin.width;
      const height = drag.origin.height;
      return {
        x: clamp(drag.origin.x + dx, 0, session.width - width),
        y: clamp(drag.origin.y + dy, 0, session.height - height),
        width,
        height,
      };
    }
    const rect = { ...drag.origin };
    const minWidth = Math.min(8, rect.width);
    const minHeight = Math.min(8, rect.height);
    const dx = point.x - drag.start.x;
    const dy = point.y - drag.start.y;
    if (drag.handle.includes("w")) {
      const nx = clamp(rect.x + dx, 0, rect.x + rect.width - minWidth);
      rect.width += rect.x - nx;
      rect.x = nx;
    }
    if (drag.handle.includes("e")) {
      rect.width = clamp(rect.width + dx, minWidth, session.width - rect.x);
    }
    if (drag.handle.includes("n")) {
      const ny = clamp(rect.y + dy, 0, rect.y + rect.height - minHeight);
      rect.height += rect.y - ny;
      rect.y = ny;
    }
    if (drag.handle.includes("s")) {
      rect.height = clamp(rect.height + dy, minHeight, session.height - rect.y);
    }
    return rect;
  };

  const startSelection = (event: ReactPointerEvent) => {
    if (!session || busy || event.button !== 0 || selectDragRef.current || switchingScreenRef.current) return;
    const target = event.target as Element;
    if (target.closest(".shot-floating, .shot-mode-switch, .shot-rec-setup-card")) return;
    const point = selectPoint(event);
    selectionMovedRef.current = false;
    if (selection) {
      const rect = normRect(selection);
      // 整屏选区不做"拖着移动"：否则整屏都被选中后没法再拖一个新区域。
      if (containsPoint(rect, point) && !isFullScreenSelection(rect)) {
        stageRef.current?.setPointerCapture(event.pointerId);
        selectDragRef.current = {
          mode: "move",
          pointerId: event.pointerId,
          handle: "",
          start: point,
          origin: rect,
          previous: rect,
        };
        return;
      }
    }
    stageRef.current?.setPointerCapture(event.pointerId);
    const next = { x: point.x, y: point.y, width: 0, height: 0 };
    selectDragRef.current = {
      mode: "new",
      pointerId: event.pointerId,
      handle: "",
      start: point,
      origin: next,
      previous: selection,
    };
  };

  const startResize = (event: ReactPointerEvent, handle: string) => {
    event.stopPropagation();
    if (!selection || busy || event.button !== 0 || selectDragRef.current) return;
    const point = selectPoint(event);
    const rect = normRect(selection);
    event.currentTarget.setPointerCapture(event.pointerId);
    selectionMovedRef.current = true;
    selectDragRef.current = {
      mode: "resize",
      pointerId: event.pointerId,
      handle,
      start: point,
      origin: rect,
      previous: rect,
    };
  };

  const moveSelection = (event: ReactPointerEvent) => {
    if (phase !== "select" || !session) return;
    // 没有按住拖动时只做窗口悬停高亮（飞书式：移动即预览要选的窗口）。
    if (!selectDragRef.current) {
      const target = event.target as HTMLElement;
      if (target.closest(".shot-floating") || selection) {
        setHoverWindow(null);
        return;
      }
      setHoverWindow(hoverAt(selectPoint(event)));
      return;
    }
    const drag = selectDragRef.current;
    if (drag.pointerId !== event.pointerId) return;
    const point = selectPoint(event);
    const distance = Math.hypot(point.x - drag.start.x, point.y - drag.start.y) * selectScale;
    if (distance >= 4) selectionMovedRef.current = true;
    if (selectionMovedRef.current) {
      setSelectDragging(true);
      setSelection(rectForDrag(drag, point));
    }
  };

  const endSelection = (event: ReactPointerEvent) => {
    const drag = selectDragRef.current;
    // 没有从画布上按下过（比如点在悬浮工具条的按钮上）就不要动选区，
    // 否则切换格式/开始录制这类点击会把用户刚框好的区域清掉。
    if (!drag || drag.pointerId !== event.pointerId) return;
    selectDragRef.current = null;
    setSelectDragging(false);
    if (event.type !== "pointerup") {
      setSelection(drag.previous);
      return;
    }
    const point = selectPoint(event);
    const distance = Math.hypot(point.x - drag.start.x, point.y - drag.start.y) * selectScale;
    if (distance >= 4) selectionMovedRef.current = true;
    if (
      tab === "shot" && drag.mode !== "resize" && !selectionMovedRef.current &&
      drag.previous && containsPoint(drag.previous, drag.start) && containsPoint(drag.previous, point)
    ) {
      void finishCopy();
      return;
    }
    // 单击可选窗或整屏。已选整屏时，单击保留它，拖动仍可重新框选。
    const hit = drag.mode === "new" && !selectionMovedRef.current
      ? drag.previous && isFullScreenSelection(drag.previous)
        ? drag.previous
        : hoverAt(point)
      : null;
    const rect = hit
      ? { x: hit.x, y: hit.y, width: hit.width, height: hit.height }
      : rectForDrag(drag, point);
    const valid = rect.width >= 6 && rect.height >= 6;
    if (valid && drag.mode === "new" && hit !== drag.previous) {
      setOps([]);
      setRedo([]);
      setTextInput(null);
      setTool("cursor");
    }
    const next = valid ? rect : drag.previous;
    selectionLockedRef.current = next !== null;
    setSelection(next);
    setHoverWindow(null);
  };

  const recoverSelectionCapture = (event: ReactPointerEvent) => {
    if (selectDragRef.current?.pointerId !== event.pointerId) return;
    if ((event.buttons & 1) && stageRef.current) {
      try {
        stageRef.current.setPointerCapture(event.pointerId);
        return;
      } catch {
        // 指针已结束时回退到取消拖动。
      }
    }
    endSelection(event);
  };

  /** 按原图像素裁剪选区。 */
  async function renderSelection(): Promise<HTMLCanvasElement> {
    if (!session?.image || !selection) throw new Error("截图选区尚未准备好");
    const rect = normRect(selection);
    const img = await loadImage(session.image);
    const canvas = document.createElement("canvas");
    const size = displaySize(rect);
    canvas.width = size.w;
    canvas.height = size.h;
    const ctx = canvas.getContext("2d");
    if (!ctx) throw new Error("创建截图画布失败");
    ctx.drawImage(
      img,
      Math.round(rect.x),
      Math.round(rect.y),
      size.w,
      size.h,
      0,
      0,
      size.w,
      size.h
    );
    return canvas;
  }

  /** 标注器里的「另存为」。 */
  async function finishSaveAs() {
    if (busy) return;
    setBusy("正在保存…");
    try {
      const item = await saveShotAs(
        await exportImageDataUrl(),
        settings?.format ?? "png"
      );
      if (!item) {
        setBusy("");
        return;
      }
      setHistoryNote(`已另存为 ${item.name}`);
      showToast(`已另存为 ${item.name}`, 1100);
      window.setTimeout(() => void closeShot(), 460);
    } catch (error) {
      showToast(String(error), 3600);
      setBusy("");
    }
  }

  /** 切换分类：截图 / 滚动截图 / 录屏。选区在三个分类间共用。 */
  function switchTab(next: "shot" | "scroll" | "record") {
    setTab(next);
  }

  async function finishScroll() {
    if (!session || !selection || busy) return;
    const rect = normRect(selection);
    setBusy("正在滚动拼接长截图…");
    try {
      const result = await scrollShot(session.id, {
        x: Math.round(rect.x),
        y: Math.round(rect.y),
        width: Math.round(rect.width),
        height: Math.round(rect.height),
      });
      const bytes = await getSessionImage(session.id);
      const imageUrl = makeImageUrl(bytes);
      setSession((current) =>
        current
          ? {
              ...current,
              mode: "edit",
              image: imageUrl,
              backdrop: imageUrl,
              width: result.width,
              height: result.height,
              origin: null,
              title: "滚动长截图",
            }
          : current
      );
      setContext({ backdrop: imageUrl, width: result.width, height: result.height });
      await beginEdit(imageUrl, null, imageUrl);
      setSelection(null);
      showToast(`已拼接 ${result.frames} 帧 · ${result.width}×${result.height}`, 2600);
    } catch (error) {
      showToast(String(error), 3600);
    } finally {
      setBusy("");
    }
  }

  /** 倒计时收尾：清掉计时器后立即调 startRecord，不隐藏覆盖层内容——
   *  倒计时数字消失后遮罩与选区保持原样显示，直到后端把覆盖层窗口缩成
   *  1×1 挪出屏幕（桌面露出 + 录制条浮出），屏幕从「遮罩」一次性切换到
   *  「桌面」，没有任何深色/黑色过渡段（旧方案隐藏内容后露出的
   *  只是窗口深色底，造成录制前黑 200ms，已废弃）。自然到点与 Enter/空格
   *  跳过共用这一条路径，recCountdownRef 关闭后不会重复启动。 */
  function beginRecordStart() {
    if (recCountdownTimerRef.current) {
      window.clearTimeout(recCountdownTimerRef.current);
      recCountdownTimerRef.current = null;
    }
    recCountdownRef.current = false;
    const start = recStartRef.current;
    recStartRef.current = null;
    setRecCountdown(null);
    if (start) void doStartRecord(start.rect, start.micName);
  }

  /** ESC 取消录屏倒计时：停掉计时器回到框选态，覆盖层与选区原样保留；
   *  同时解除「开始录制已触发」标记，录制设置卡恢复显示。 */
  function cancelRecCountdown() {
    if (recCountdownTimerRef.current) {
      window.clearTimeout(recCountdownTimerRef.current);
      recCountdownTimerRef.current = null;
    }
    recCountdownRef.current = false;
    recStartRef.current = null;
    setRecCountdown(null);
    setRecStarting(false);
  }

  /** Enter/空格跳过倒计时：立即走与自然到点相同的启动路径（不改选区）；
   *  已被取消时直接忽略，保持不可重入。 */
  function skipRecCountdown() {
    if (!recCountdownRef.current) return;
    beginRecordStart();
  }

  /**
   * 开始录制的公共入口（底部「开始录制」按钮 / Ctrl+Shift+G 都走这里）。
   * 先做 3 秒倒计时给用户一个反悔窗口（期间覆盖层全屏保持，冻结帧里就是
   * 即将录制的内容，画面零变化；Esc 取消回框选态），数字走完后立即调
   * startRecord，遮罩与选区保持显示直到后端把窗口缩走。倒计时进行中
   * 重复触发直接忽略。
   */
  async function finishRecord() {
    if (!session || !selection || busy) return;
    if (recCountdownRef.current) return;
    if (!session.origin) {
      showToast("窗口/图片会话不能录制，请框选屏幕区域后再录", 3600);
      return;
    }
    const rect = normRect(selection);
    // 麦克风开着却没有有效设备（列表空 / 还没选）时明确告知将无声，
    // 不静默录出「以为有声」的视频；后端对 null 一律正常录制
    const wantsMic = micEnabled && recFormat === "mp4";
    const micName = wantsMic && micDevice ? micDevice : null;
    if (wantsMic && !micName && ffmpegReady) {
      showToast("未检测到可用的麦克风设备，本次录制不含人声", 3600);
    }
    recCountdownRef.current = true;
    // 锁定本次启动参数，Enter/空格跳过时无需重新计算选区/麦克风
    recStartRef.current = { rect, micName };
    // 进入倒计时即标记「开始录制已触发」：倒计时卡与设置卡都在锚点位置，
    // 数字消失解除倒计时锁时若不靠此标记压住，设置卡会闪现一帧
    setRecStarting(true);
    setRecCountdown(3);
    const tick = (left: number) => {
      if (!recCountdownRef.current) return; // 已被 ESC 取消
      if (left > 1) {
        setRecCountdown(left - 1);
        recCountdownTimerRef.current = window.setTimeout(() => tick(left - 1), 1000);
        return;
      }
      // 数字走完：立即开始录制，遮罩与选区保持显示直到后端把窗口缩走
      beginRecordStart();
    };
    recCountdownTimerRef.current = window.setTimeout(() => tick(3), 1000);
  }

  /** 倒计时结束后的真正启动：调后端（后端把覆盖层窗口缩走）并把结果反馈出来。 */
  async function doStartRecord(rect: ShotRect, micName: string | null) {
    if (!session) return;
    setBusy("正在准备录屏…");
    try {
      // 后端把覆盖层窗口缩成 1×1 挪出屏幕并浮出录制条（自动避开选区，四角
      // 都放不下时隐藏、改用 Ctrl+Shift+G 结束），这里只负责把选区传过去。
      const started = await startRecord(
        session.id,
        {
          x: Math.round(rect.x),
          y: Math.round(rect.y),
          width: Math.round(rect.width),
          height: Math.round(rect.height),
        },
        {
          format: recFormat,
          cursor: recCursor,
          mic: micName,
        }
      );
      // 非致命提示（如「未检测到系统声设备」）只 toast 一次，不阻塞录制；
      // 成功后覆盖层窗口已被缩走挪出屏幕，recStarting 保持 true 压住设置卡
      //（窗口已不可见，无视觉影响），下次截图整页重载时自然复位
      if (started.notice) showToast(started.notice, 4200);
    } catch (error) {
      // 启动失败：后端已把覆盖层窗口放回屏幕，覆盖层保持原样显示错误 toast；
      // 解除「开始录制已触发」标记，录制设置卡恢复显示供用户重试
      setRecStarting(false);
      showToast(String(error), 4200);
    } finally {
      setBusy("");
    }
  }

  const imagePoint = (event: ReactPointerEvent): Point => {
    const canvas = canvasRef.current;
    if (!canvas || !display) return { x: 0, y: 0 };
    const rect = canvas.getBoundingClientRect();
    return {
      x: clamp(((event.clientX - rect.left) / rect.width) * canvas.width, 0, canvas.width),
      y: clamp(((event.clientY - rect.top) / rect.height) * canvas.height, 0, canvas.height),
    };
  };

  const drawPointerDown = (event: ReactPointerEvent<HTMLCanvasElement>) => {
    if (tool === "cursor" || busy || event.button !== 0 || selectDragRef.current) return;
    event.stopPropagation();
    const point = imagePoint(event);
    if (tool === "text") {
      setTextInput({ x: point.x, y: point.y, value: "" });
      return;
    }
    if (tool === "number") {
      const n = ops.reduce((max, op) => (op.type === "number" ? Math.max(max, op.n) : max), 0) + 1;
      const unit = 1 / Math.max(0.05, display?.scale ?? 1);
      setOps((current) => [
        ...current,
        {
          type: "number",
          x: point.x,
          y: point.y,
          n,
          size: 28 * unit,
          color,
          width: stroke * unit,
        },
      ]);
      setRedo([]);
      return;
    }
    event.currentTarget.setPointerCapture(event.pointerId);
    drawDragRef.current = { start: point, points: [point.x, point.y] };
    const unit = 1 / Math.max(0.05, display?.scale ?? 1);
    let next: Op | null = null;
    if (tool === "rect" || tool === "ellipse" || tool === "mosaic" || tool === "blur") {
      next = {
        type: tool,
        x: point.x,
        y: point.y,
        w: 0,
        h: 0,
        color,
        width: stroke * unit,
      };
    } else if (tool === "arrow") {
      next = {
        type: "arrow",
        x1: point.x,
        y1: point.y,
        x2: point.x,
        y2: point.y,
        color,
        width: stroke * unit,
      };
    } else if (tool === "pen" || tool === "marker") {
      next = {
        type: tool,
        points: [point.x, point.y],
        color,
        width: (tool === "marker" ? stroke * 3.2 : stroke) * unit,
      };
    }
    draftRef.current = next;
    setDraft(next);
  };

  const drawPointerMove = (event: ReactPointerEvent<HTMLCanvasElement>) => {
    const drag = drawDragRef.current;
    if (!drag || !draftRef.current) return;
    const point = imagePoint(event);
    const start = drag.start;
    const current = draftRef.current;
    let next: Op;
    if (current.type === "rect" || current.type === "ellipse" || current.type === "mosaic" || current.type === "blur") {
      next = { ...current, x: Math.min(start.x, point.x), y: Math.min(start.y, point.y), w: Math.abs(point.x - start.x), h: Math.abs(point.y - start.y) };
    } else if (current.type === "arrow") {
      next = { ...current, x2: point.x, y2: point.y };
    } else if (current.type === "pen" || current.type === "marker") {
      drag.points = [...drag.points, point.x, point.y];
      next = { ...current, points: drag.points };
    } else {
      return;
    }
    draftRef.current = next;
    setDraft(next);
  };

  const drawPointerUp = (event: ReactPointerEvent<HTMLCanvasElement>) => {
    const drag = drawDragRef.current;
    const current = draftRef.current;
    if (!drag) return;
    drawDragRef.current = null;
    draftRef.current = null;
    setDraft(null);
    if (!current) return;
    if (event.currentTarget.hasPointerCapture(event.pointerId)) {
      event.currentTarget.releasePointerCapture(event.pointerId);
    }
    let commit: Op | null = current;
    if (current.type === "rect" || current.type === "ellipse" || current.type === "mosaic" || current.type === "blur") {
      if (current.w < 3 || current.h < 3) commit = null;
    } else if (current.type === "arrow") {
      if (Math.hypot(current.x2 - current.x1, current.y2 - current.y1) < 5) commit = null;
    } else if (current.type === "pen" || current.type === "marker") {
      if (current.points.length < 6) commit = null;
    }
    if (commit) {
      setOps((list) => [...list, commit as Op]);
      setRedo([]);
    }
  };

  function commitText() {
    if (cancelTextRef.current) {
      cancelTextRef.current = false;
      setTextInput(null);
      return;
    }
    if (!textInput || !textInput.value.trim()) {
      setTextInput(null);
      return;
    }
    const unit = 1 / Math.max(0.05, display?.scale ?? 1);
    const op: Op = {
      type: "text",
      x: textInput.x,
      y: textInput.y,
      text: textInput.value,
      size: 24 * unit,
      color,
      width: stroke * unit,
    };
    setOps((list) => [...list, op]);
    setRedo([]);
    setTextInput(null);
  }

  function undoStep() {
    if (!ops.length) return;
    const last = ops[ops.length - 1];
    setOps(ops.slice(0, -1));
    setRedo([...redo, last]);
  }

  function redoStep() {
    if (!redo.length) return;
    const last = redo[redo.length - 1];
    setOps([...ops, last]);
    setRedo(redo.slice(0, -1));
  }

  function reselect() {
    if (!session) return;
    setPhase("select");
    setSelection(null);
    setOps([]);
    setRedo([]);
    setDraft(null);
    setBaseImage("");
    setOrigin(null);
    setTextInput(null);
    setTool("cursor");
    setContext({
      backdrop: session.image ?? session.backdrop ?? "",
      width: session.width,
      height: session.height,
    });
  }

  async function getExportCanvas(): Promise<HTMLCanvasElement> {
    if (phase === "select" && !inlineSelection) return renderSelection();
    const canvas = canvasRef.current;
    if (!canvas) throw new Error("画布尚未准备好");
    return canvas;
  }

  async function exportImageBytes(): Promise<Uint8Array> {
    redraw();
    return canvasToPngBytes(await getExportCanvas());
  }

  /** 保存、贴图和二维码使用 data URL。 */
  async function exportImageDataUrl(): Promise<string> {
    return pngBytesToDataUrl(await exportImageBytes());
  }

  async function finishCopy() {
    if (busy || selectDragRef.current) return;
    setBusy("正在复制到剪贴板…");
    try {
      const canvas = await getExportCanvas();
      const png = canvasToPngBytes(canvas);
      if (IS_TAURI && IS_WINDOWS) {
        const ctx = canvas.getContext("2d");
        if (!ctx) throw new Error("画布尚未准备好");
        const pixels = ctx.getImageData(0, 0, canvas.width, canvas.height);
        await copyShotBitmap(pixels, await png);
      } else {
        await copyShot(await png);
      }
      await closeShot();
    } catch (error) {
      showToast(String(error), 3600);
      setBusy("");
    }
  }

  async function finishSave() {
    if (busy) return;
    setBusy("正在保存…");
    try {
      const bytes = await exportImageBytes();
      const item = await saveShot(
        await pngBytesToDataUrl(bytes),
        settings?.format ?? "png"
      );
      setHistoryNote(`已保存 ${item.name}`);
      let extra = "";
      if (settings?.autoCopy) {
        try {
          await copyShot(bytes);
          extra = "，已复制";
        } catch {
          extra = "";
        }
      }
      if (settings?.autoPin) {
        try {
          await pinShot(await pngBytesToDataUrl(bytes));
          extra += "，已贴图";
        } catch {
          extra = "";
        }
      }
      showToast(`已保存${extra}`, 1100);
      window.setTimeout(() => void closeShot(), 480);
    } catch (error) {
      showToast(String(error), 3600);
      setBusy("");
    }
  }

  async function finishPin() {
    if (busy) return;
    setBusy("正在创建贴图…");
    try {
      await pinShot(await exportImageDataUrl());
      showToast("已贴到桌面", 900);
      window.setTimeout(() => void closeShot(), 300);
    } catch (error) {
      showToast(String(error), 3600);
      setBusy("");
    }
  }

  function closeShot() {
    ocrRequest.current?.abort();
    return closeShotWindow();
  }

  async function translateOcr(result: OcrResult) {
    const pending: OcrModal = { kind: "ocr", result, translation: { state: "loading" } };
    setModal(pending);
    let translation: ShotTranslation;
    try {
      translation = { state: "ready", text: await translateText(result.text) };
    } catch (error) {
      translation = { state: "error", message: error instanceof Error ? error.message : String(error) };
    }
    // 关闭结果或重新截图后，不让旧请求重新打开结果窗口。
    setModal((current) => current === pending ? { ...pending, translation } : current);
  }

  async function runOcr(translate = false) {
    if (busy) return;
    const request = new AbortController();
    ocrRequest.current = request;
    setBusy("正在识别文字…");
    try {
      redraw();
      const canvas = await getExportCanvas();
      const ctx = canvas.getContext("2d");
      if (!ctx) throw new Error("画布尚未准备好");
      const result = await ocrShot(ctx.getImageData(0, 0, canvas.width, canvas.height));
      if (request.signal.aborted) return;
      if (translate && result.ok && result.text.trim()) {
        void translateOcr(result);
      } else {
        setModal({ kind: "ocr", result });
      }
    } catch (error) {
      if (!request.signal.aborted) showToast(String(error), 4200);
    } finally {
      if (ocrRequest.current === request) ocrRequest.current = null;
      setBusy("");
    }
  }

  async function runQr() {
    if (busy) return;
    setBusy("正在识别二维码…");
    try {
      const result = await qrShot(await exportImageDataUrl());
      setModal({ kind: "qr", result });
    } catch (error) {
      showToast(String(error), 4200);
    } finally {
      setBusy("");
    }
  }

  async function copyModalText(text: string) {
    try {
      await copyText(text);
      showToast("文字已复制", 1100);
    } catch {
      showToast("复制失败，请手动选择", 1600);
    }
  }

  const canvasStyle = display
    ? {
        left: display.left,
        top: display.top,
        width: display.width,
        height: display.height,
      }
    : undefined;

  // 倒计时期间冻结指针交互：按钮、选区拖拽都不再响应（键盘 Esc 仍可取消），
  // 避免录制即将开始时选区又被改动；数字消失后立即恢复（随后端缩窗自然失效）
  const recCountdownLock = recCountdown !== null;

  // 录制设置卡：record 分类框好选区后显示（底部工具栏同时让位）。倒计时 /
  // 隐藏期间与拖动调整选区时让位隐藏——点「开始录制」后设置卡消失、倒计时
  // 卡原地出现（同位衔接）；拖选时不挡手，松手即回。recStarting 压住倒计时
  // 结束后的渲染：数字消失解除倒计时锁，但启动流程还在推进（后端正在缩窗），
  // 设置卡不能再回来（否则闪现一帧后被挪走的窗口带走）。
  const recSetupVisible =
    tab === "record" &&
    selection !== null &&
    !recCountdownLock &&
    !selectDragging &&
    !recStarting;

  // 设置卡 / 倒计时卡的锚点：选区矩形的中心（CSS px，selectionCss 已含
  // DPI 缩放）。卡片用 translate(-50%,-50%) 挂到这个点上——框选占屏幕
  // 哪个角落，卡就显示在哪个角落，不再固定屏幕中央。
  const recAnchor = selectionCss
    ? {
        left: selectionCss.left + selectionCss.width / 2,
        top: selectionCss.top + selectionCss.height / 2,
      }
    : null;

  return (
    <div
      ref={stageRef}
      className={`shot-root phase-${phase} ${phase === "edit" || inlineSelection ? "tool-" + tool : ""} ${
        recCountdownLock ? "rec-countdown" : ""
      }`}
      onPointerDown={phase === "select" ? startSelection : undefined}
      onPointerMove={phase === "select" ? moveSelection : undefined}
      onPointerUp={phase === "select" ? endSelection : undefined}
      onPointerCancel={phase === "select" ? endSelection : undefined}
      onLostPointerCapture={phase === "select" ? recoverSelectionCapture : undefined}
    >
      {phase === "loading" ? (
        <div className="shot-loading">
          <span className="shot-spinner" />
          <div>{busy || "正在获取屏幕画面…"}</div>
        </div>
      ) : null}

      {phase === "select" && session?.image ? (
        <>
          <img
            ref={screenImgRef}
            className="shot-freeze"
            src={session.image}
            alt=""
            draggable={false}
            onLoad={redraw}
          />
          {!selectionCss ? <div className="shot-dim shot-dim-full" /> : null}
          {selectionCss ? (
            <>
              <div
                className="shot-dim"
                style={{ left: 0, top: 0, width: "100%", height: selectionCss.top }}
              />
              <div
                className="shot-dim"
                style={{
                  left: 0,
                  top: selectionCss.top + selectionCss.height,
                  width: "100%",
                  bottom: 0,
                }}
              />
              <div
                className="shot-dim"
                style={{
                  left: 0,
                  top: selectionCss.top,
                  width: selectionCss.left,
                  height: selectionCss.height,
                }}
              />
              <div
                className="shot-dim"
                style={{
                  left: selectionCss.left + selectionCss.width,
                  right: 0,
                  top: selectionCss.top,
                  height: selectionCss.height,
                }}
              />
              <div
                className={`shot-selection${inlineSelection ? " is-annotatable" : ""}`}
                style={{
                  left: selectionCss.left,
                  top: selectionCss.top,
                  width: selectionCss.width,
                  height: selectionCss.height,
                }}
              >
                {HANDLES.map(([handle, x, y]) => (
                  <span
                    key={handle}
                    className={`shot-handle handle-${handle}`}
                    style={{ left: `${x}%`, top: `${y}%` }}
                    onPointerDown={(event) => startResize(event, handle)}
                  />
                ))}
                <span className="shot-size-pill">
                  {Math.round(selectionCss.rect.width)} × {Math.round(selectionCss.rect.height)}
                </span>
              </div>
            </>
          ) : null}
          {hoverCss ? (
            <div className="shot-window-hover" style={hoverCss}>
              <span className="shot-window-tag">
                {hoverWindow?.app}
                {hoverWindow?.title ? ` · ${hoverWindow.title}` : ""}
              </span>
            </div>
          ) : null}
          {/* 顶部一体栏：替代原先「信息条 + 模式条」上下两个胶囊。一行内容：
              左侧截图/滚动/录屏模式切换 + 细分隔线 + 右侧分辨率与 Esc 键位
              提示（弱化色），长提示文字删除让信息更克制。栏本体
              pointer-events:none（按住栏空白处照样框选），仅左侧模式切换
              恢复事件并阻断冒泡，避免误触底下的框选；显隐沿用（框选阶段常驻） */}
          <div className="shot-top-bar">
            <div
              className="shot-mode-switch"
              role="group"
              aria-label="截图分类"
              onPointerDown={(e) => e.stopPropagation()}
            >
              <button
                type="button"
                className={tab === "shot" ? "active" : ""}
                title="截一张图（拖动框选 / 单击选窗 / 桌面单击整屏）"
                onClick={() => switchTab("shot")}
              >
                <ShotIcon name="crop" size={14} /> 截图
              </button>
              <button
                type="button"
                className={tab === "scroll" ? "active" : ""}
                title="框选滚动区域后自动滚动拼接成长图"
                onClick={() => switchTab("scroll")}
              >
                <ShotIcon name="scroll" size={14} /> 滚动截图
              </button>
              <button
                type="button"
                className={tab === "record" ? "active" : ""}
                title="框选区域录屏（MP4 最长 1 小时 · GIF 最长 5 分钟）"
                onClick={() => switchTab("record")}
              >
                <span className="shot-rec-dot" /> 录屏
              </button>
            </div>
            <span className="shot-top-sep" />
            <span className="shot-top-meta">
              {session.monitor.width} × {session.monitor.height}
            </span>
            {/* Esc 仍是唯一退出方式，键位提示收敛在栏右侧 */}
            <span className="shot-top-esc"><kbd>Esc</kbd> 取消</span>
          </div>
          {tab === "scroll" && selection ? (
            <div className="shot-floating shot-select-actions" onPointerDown={(e) => e.stopPropagation()}>
              <button
                type="button"
                className="shot-btn primary"
                disabled={busy !== ""}
                title="选区里的页面会自动滚动并拼接成长图"
                onClick={() => void finishScroll()}
              >
                <ShotIcon name="scroll" size={14} /> 开始滚动
              </button>
            </div>
          ) : null}
          {ffmpegProgress ? (
            <div className="shot-ffmpeg-progress" role="status">
              <div
                className={`shot-ffmpeg-progress-track${
                  ffmpegProgress.total || ffmpegProgress.stage === "done" ? "" : " indeterminate"
                }`}
              >
                <span
                  style={{
                    width: `${
                      ffmpegProgress.total
                        ? Math.min(
                            100,
                            Math.round((ffmpegProgress.downloaded / ffmpegProgress.total) * 100)
                          )
                        : ffmpegProgress.stage === "done"
                          ? 100
                          : 34
                    }%`,
                  }}
                />
              </div>
              <span className="shot-ffmpeg-progress-text">
                {ffmpegProgress.stage === "download"
                  ? `${(ffmpegProgress.downloaded / 1024 / 1024).toFixed(1)} MB${
                      ffmpegProgress.total
                        ? ` / ${(ffmpegProgress.total / 1024 / 1024).toFixed(1)} MB`
                        : ""
                    }（下载源 ${ffmpegProgress.sourceIndex}/${ffmpegProgress.sourceTotal}）`
                  : ffmpegProgress.message}
              </span>
            </div>
          ) : null}
          {recSetupVisible && selection && recAnchor ? (
            // 录制设置卡：锚在选区中心、与倒计时卡同位衔接、同一套深色毛玻璃
            // 语言。外层是选区中心上的一个定位点（不接事件，点空白处照常
            // 框选），卡片本身可交互且 onPointerDown 阻止冒泡，避免误触
            // 底下的框选。
            <div
              className="shot-rec-setup"
              style={{ left: recAnchor.left, top: recAnchor.top }}
            >
              <div
                className="shot-rec-setup-card"
                onPointerDown={(e) => e.stopPropagation()}
              >
                <div className="shot-rec-setup-head">
                  <span className="shot-rec-dot" />
                  <b>录制设置</b>
                  <span className="shot-rec-setup-size">
                    选区 {Math.round(normRect(selection).width)} ×{" "}
                    {Math.round(normRect(selection).height)}
                    {recFormat === "gif" ? " · GIF 最长 5 分钟" : " · MP4 最长 1 小时"}
                  </span>
                </div>
                <div className="shot-rec-setup-row">
                  <div className="shot-rec-format" role="group" aria-label="录屏格式">
                    {IS_MAC || IS_WINDOWS ? (
                      <button
                        type="button"
                        className={recFormat === "mp4" ? "active" : ""}
                        title={
                          IS_MAC
                            ? "MP4 视频：画面流畅、体积适中，支持裁剪"
                            : "MP4 视频：画面流畅、可带音轨（首次使用需下载 ffmpeg，约 100MB）"
                        }
                        onClick={() => setRecFormat("mp4")}
                      >
                        MP4
                      </button>
                    ) : null}
                    <button
                      type="button"
                      className={recFormat === "gif" ? "active" : ""}
                      title="GIF 动图：体积小，适合贴到聊天窗口"
                      onClick={() => setRecFormat("gif")}
                    >
                      GIF
                    </button>
                  </div>
                  <button
                    type="button"
                    className={recCursor ? "shot-rec-toggle on" : "shot-rec-toggle"}
                    title="录制时是否把鼠标指针画进画面"
                    onClick={() => setRecCursor((value) => !value)}
                  >
                    <span className="shot-rec-switch" />
                    鼠标
                  </button>
                  {!IS_MAC && !IS_WINDOWS ? (
                    <span className="shot-rec-setup-note">当前平台仅支持 GIF</span>
                  ) : null}
                </div>
                {IS_WINDOWS ? (
                  recFormat === "mp4" ? (
                    <div className="shot-rec-setup-row">
                      <button
                        type="button"
                        className={micEnabled ? "shot-rec-toggle on" : "shot-rec-toggle"}
                        disabled={ffmpegReady === false}
                        title={
                          ffmpegReady === false
                            ? "需先下载 ffmpeg 才能录制麦克风"
                            : "录制时是否采集麦克风人声"
                        }
                        onClick={() =>
                          updateMicSettings(!micEnabled, micDevice || audioDevices?.[0]?.name || "")
                        }
                      >
                        <span className="shot-rec-switch" />
                        麦克风
                      </button>
                      {ffmpegReady === false ? (
                        <>
                          <button
                            type="button"
                            className="shot-btn ghost"
                            title="MP4 录制依赖 ffmpeg：下载到程序目录 bin\ 下，约 100MB，只需一次"
                            disabled={ffmpegProgress !== null}
                            onClick={downloadFfmpeg}
                          >
                            {ffmpegProgress ? "下载中…" : "下载 ffmpeg"}
                          </button>
                          {!ffmpegProgress ? (
                            <span className="shot-rec-setup-note">
                              未安装 ffmpeg，本次将录制为 GIF
                            </span>
                          ) : null}
                        </>
                      ) : micEnabled ? (
                        audioDevices === null ? (
                          <select className="shot-rec-select" disabled value="">
                            <option value="">正在读取设备…</option>
                          </select>
                        ) : audioDevices.length === 0 ? (
                          <span
                            className="shot-rec-setup-note"
                            title="没有检测到任何音频输入设备，本次录制将不含人声"
                          >
                            未检测到麦克风
                          </span>
                        ) : (
                          <select
                            className="shot-rec-select"
                            value={micDevice}
                            title="选择要录入的麦克风设备"
                            onChange={(event) => updateMicSettings(true, event.target.value)}
                          >
                            {(audioDevices ?? []).map((device) => (
                              <option key={device.name} value={device.name}>
                                {device.label}
                              </option>
                            ))}
                          </select>
                        )
                      ) : null}
                    </div>
                  ) : (
                    <div className="shot-rec-setup-row">
                      <span
                        className="shot-rec-toggle disabled"
                        title="GIF 无音轨，切到 MP4 才能录声音"
                      >
                        <span className="shot-rec-switch" />
                        麦克风
                      </span>
                      <span className="shot-rec-setup-note">GIF 无音轨，切到 MP4 才能录声音</span>
                    </div>
                  )
                ) : null}
                <div className="shot-rec-setup-actions">
                  <button
                    type="button"
                    className="shot-btn"
                    title="清除选区，回到框选状态（Esc 取消整次截图）"
                    onClick={() => setSelection(null)}
                  >
                    取消
                  </button>
                  <button
                    type="button"
                    className="shot-btn record solid"
                    disabled={!selection || !session.origin || busy !== ""}
                    title={
                      session.origin
                        ? `开始录屏，最长 ${recFormat === "gif" ? "5 分钟（GIF）" : "1 小时（MP4）"}（${shortcutText("Ctrl+Shift+G")}）`
                        : "窗口/图片会话不能录制，请框选屏幕区域后再录"
                    }
                    onClick={() => void finishRecord()}
                  >
                    <span className="shot-rec-dot" /> 开始录制
                  </button>
                </div>
              </div>
            </div>
          ) : null}
          {recCountdown !== null && recAnchor ? (
            // 倒计时卡与设置卡同位：都锚在选区中心，点「开始录制」后原地衔接
            <div
              className="shot-rec-countdown"
              role="status"
              aria-live="polite"
              style={{ left: recAnchor.left, top: recAnchor.top }}
            >
              {/* 深色毛玻璃底板：保证亮色桌面上数字对比度可读，只压底板不压画面 */}
              <div className="shot-rec-countdown-card">
                {/* key 让每个数字重新挂载，入场缩放动画每次都重放 */}
                <span className="shot-rec-countdown-num" key={recCountdown}>
                  {recCountdown}
                </span>
                <span className="shot-rec-countdown-tip">
                  即将开始录制 · <kbd>Esc</kbd> 取消 · <kbd>Enter</kbd> 跳过
                </span>
              </div>
            </div>
          ) : null}
        </>
      ) : null}

      {phase === "edit" || (inlineSelection && !selectDragging) ? (
        <>
          {phase === "edit" && context ? (
            <>
              <img
                className={`shot-backdrop ${origin ? "is-exact" : ""}`}
                src={context.backdrop}
                alt=""
                draggable={false}
              />
              <div className="shot-editor-vignette" />
            </>
          ) : null}
          <div
            className={`shot-canvas-wrap${inlineSelection ? ` is-inline tool-${tool}` : ""}`}
            style={canvasStyle}
          >
            <canvas
              ref={canvasRef}
              className="shot-canvas"
              width={imageSize.w || 1}
              height={imageSize.h || 1}
              onPointerDown={drawPointerDown}
              onPointerMove={drawPointerMove}
              onPointerUp={drawPointerUp}
              onPointerCancel={drawPointerUp}
            />
            {textInput ? (
              <textarea
                className="shot-text-input"
                autoFocus
                style={{
                  left: `${textInput.x * (display?.scale ?? 1)}px`,
                  top: `${textInput.y * (display?.scale ?? 1)}px`,
                  fontSize: `${Math.max(13, 24 * (display?.scale ?? 1))}px`,
                  color,
                  borderColor: color,
                  width: `${Math.max(130, 240 * (display?.scale ?? 1))}px`,
                }}
                value={textInput.value}
                onChange={(event) => setTextInput({ ...textInput, value: event.target.value })}
                onBlur={commitText}
                onKeyDown={(event) => {
                  if (event.key === "Enter" && !event.shiftKey) {
                    event.preventDefault();
                    event.currentTarget.blur();
                  }
                  if (event.key === "Escape") {
                    event.preventDefault();
                    event.stopPropagation();
                    cancelTextRef.current = true;
                    event.currentTarget.blur();
                  }
                }}
              />
            ) : null}
            {!inlineSelection ? (
              <span className="shot-canvas-badge">{baseSize.w} × {baseSize.h}</span>
            ) : null}
          </div>

          {phase === "edit" ? (
            <div className="shot-edit-top">
              <span className="shot-live-dot" />
              <span>{session?.title ?? "截图"}</span>
              <span className="shot-top-sep" />
              <span>{baseSize.w} × {baseSize.h}</span>
              {historyNote ? (
                <>
                  <span className="shot-top-sep" />
                  <span className="shot-saved-note">{historyNote}</span>
                </>
              ) : null}
            </div>
          ) : null}

          <div className="shot-toolbar-wrap shot-floating" onPointerDown={(event) => event.stopPropagation()}>
            <div className="shot-toolbar">
              <div className="shot-tool-group">
                {TOOL_META.map((item) => (
                  <button
                    key={item.key}
                    type="button"
                    className={`shot-tool ${tool === item.key ? "active" : ""}`}
                    title={`${item.label} (${item.hotkey})`}
                    onClick={() => {
                      setTool(item.key);
                      if (item.key !== "text") setTextInput(null);
                    }}
                  >
                    <ShotIcon name={item.key} size={16} />
                  </button>
                ))}
              </div>
              <span className="shot-divider" />
              <div className="shot-color-group">
                {COLORS.map((value) => (
                  <button
                    key={value}
                    type="button"
                    className={`shot-color ${color === value ? "active" : ""}`}
                    style={{ background: value }}
                    title="画笔颜色"
                    onClick={() => setColor(value)}
                  />
                ))}
              </div>
              <span className="shot-divider" />
              <div className="shot-width-group">
                {WIDTHS.map((value) => (
                  <button
                    key={value}
                    type="button"
                    className={`shot-width ${stroke === value ? "active" : ""}`}
                    title={`线条粗细 ${value}`}
                    onClick={() => setStroke(value)}
                  >
                    <span style={{ width: value + 2, height: value + 2 }} />
                  </button>
                ))}
              </div>
              <span className="shot-divider" />
              <div className="shot-action-group">
                <button type="button" className="shot-action" title={`撤销 (${shortcutText("Ctrl+Z")})`} onClick={undoStep} disabled={!ops.length}>
                  <ShotIcon name="undo" size={15} />
                </button>
                <button type="button" className="shot-action" title={`重做 (${shortcutText("Ctrl+Y")})`} onClick={redoStep} disabled={!redo.length}>
                  <ShotIcon name="redo" size={15} />
                </button>
                <button type="button" className="shot-action" title="重新框选" onClick={reselect} disabled={!session}>
                  <ShotIcon name="crop" size={15} />
                </button>
              </div>
              <span className="shot-divider" />
              <div className="shot-action-group">
                <button type="button" className="shot-action" title={`提取文字（${shortcutText("Ctrl+Shift+O")}）`} onClick={() => void runOcr()}>
                  <ShotIcon name="ocr" size={15} />
                </button>
                <button
                  type="button"
                  className="shot-action"
                  aria-label="截图翻译"
                  title={`截图翻译（${shortcutText("Ctrl+Shift+T")}）`}
                  onClick={() => void runOcr(true)}
                >
                  <ShotIcon name="translate" size={15} />
                </button>
                <button type="button" className="shot-action" title={`识别二维码（${shortcutText("Ctrl+Shift+Q")}）`} onClick={() => void runQr()}>
                  <ShotIcon name="qr" size={15} />
                </button>
                <button type="button" className="shot-action" title={`贴到桌面（${shortcutText("Ctrl+P")}）`} onClick={() => void finishPin()}>
                  <ShotIcon name="pin" size={15} />
                </button>
                <button type="button" className="shot-action" title={`复制 (${shortcutText("Ctrl+C")})`} onClick={() => void finishCopy()}>
                  <ShotIcon name="copy" size={15} />
                </button>
                <button
                  type="button"
                  className="shot-action"
                  title={`另存为…（${shortcutText("Ctrl+Shift+S")}）`}
                  aria-label="另存为"
                  onClick={() => void finishSaveAs()}
                >
                  <ShotIcon name="download" size={15} />
                </button>
              </div>
              <span className="shot-divider" />
              <button
                type="button"
                className="shot-btn save icon"
                title={`保存到截图文件夹（${shortcutText("Ctrl+S")}，按设置自动复制/贴图）`}
                aria-label="保存"
                onClick={() => void finishSave()}
              >
                <ShotIcon name="save" size={15} />
              </button>
              <button type="button" className="shot-close" title="关闭 (Esc)" onClick={() => void closeShot()}>
                <ShotIcon name="close" size={15} />
              </button>
            </div>
            <div className="shot-toolbar-hint">
              <Shortcut combo="Ctrl+C" /> 复制
              <span>·</span>
              <Shortcut combo="Ctrl+S" /> 保存
              <span>·</span>
              <Shortcut combo="Ctrl+Z" /> 撤销
              <span>·</span>
              <kbd>⌫</kbd> 重选
            </div>
          </div>
        </>
      ) : null}

      {busy ? (
        <div className="shot-busy">
          <span className="shot-spinner" />
          <span>{busy}</span>
        </div>
      ) : null}

      {toast ? <div className="shot-toast">{toast}</div> : null}

      {modal ? (
        <div className="shot-modal-backdrop" onPointerDown={() => setModal(null)}>
          <div
            className={`shot-modal${modal.kind === "ocr" && modal.translation ? " shot-modal--translation" : ""}`}
            role="dialog"
            aria-modal="true"
            aria-labelledby="shot-result-title"
            onPointerDown={(event) => event.stopPropagation()}
          >
            <div className="shot-modal-head">
              <div>
                <b id="shot-result-title">
                  {modal.kind === "ocr" ? (modal.translation ? "截图翻译" : "提取文字") : "二维码识别"}
                </b>
                <span>
                  {modal.kind === "ocr"
                    ? modal.result.ok
                      ? `${modal.result.lines.length} 行 · 本地识别`
                      : "未识别到文字"
                    : modal.result.ok
                      ? `${modal.result.texts.length} 个结果`
                      : "未识别到二维码"}
                </span>
              </div>
              <button type="button" aria-label="关闭" onClick={() => setModal(null)}>
                <ShotIcon name="close" size={15} />
              </button>
            </div>
            {modal.kind === "ocr" ? (
              modal.translation ? (
                <ShotTranslationResult
                  original={modal.result.text}
                  translation={modal.translation}
                  onCopy={copyModalText}
                  onRetry={() => void translateOcr(modal.result)}
                />
              ) : modal.result.ok ? (
                <>
                  <textarea readOnly value={modal.result.text} />
                  <div className="shot-modal-actions">
                    <button type="button" className="shot-btn" onClick={() => void copyModalText(modal.result.text)}>
                      复制全部
                    </button>
                    <button type="button" className="shot-btn" onClick={() => void translateOcr(modal.result)}>
                      翻译成简体中文
                    </button>
                    <button type="button" className="shot-btn primary" onClick={() => setModal(null)}>
                      完成
                    </button>
                  </div>
                </>
              ) : (
                <div className="shot-modal-empty">{modal.result.error || "未识别到文字"}</div>
              )
            ) : modal.result.ok ? (
              <div className="shot-qr-list">
                {modal.result.texts.map((text) => (
                  <button
                    key={text}
                    type="button"
                    className="shot-qr-item"
                    onClick={() => void copyModalText(text)}
                    title="复制"
                  >
                    <span>{text}</span>
                    <ShotIcon name="copy" size={13} />
                  </button>
                ))}
              </div>
            ) : (
              <div className="shot-modal-empty">{modal.result.error || "未识别到二维码"}</div>
            )}
          </div>
        </div>
      ) : null}
    </div>
  );
}

function drawArrow(
  ctx: CanvasRenderingContext2D,
  x1: number,
  y1: number,
  x2: number,
  y2: number,
  width: number
) {
  const angle = Math.atan2(y2 - y1, x2 - x1);
  const head = Math.max(width * 4.2, 14);
  const hx = x2 - Math.cos(angle) * head;
  const hy = y2 - Math.sin(angle) * head;
  ctx.beginPath();
  ctx.moveTo(x1, y1);
  ctx.lineTo(hx, hy);
  ctx.stroke();
  ctx.beginPath();
  ctx.moveTo(x2, y2);
  ctx.lineTo(x2 - Math.cos(angle - 0.46) * head, y2 - Math.sin(angle - 0.46) * head);
  ctx.lineTo(x2 - Math.cos(angle + 0.46) * head, y2 - Math.sin(angle + 0.46) * head);
  ctx.closePath();
  ctx.fill();
}

/** 分离式箱式模糊（横竖各一遍），落在新数组里。 */
function boxBlur(
  src: Uint8ClampedArray,
  w: number,
  h: number,
  radius: number
): Uint8ClampedArray {
  const r = Math.max(1, Math.round(radius));
  const win = r * 2 + 1;
  const tmp = new Uint8ClampedArray(src.length);
  const out = new Uint8ClampedArray(src.length);
  for (let y = 0; y < h; y++) {
    const row = y * w * 4;
    let s0 = 0;
    let s1 = 0;
    let s2 = 0;
    let s3 = 0;
    for (let k = -r; k <= r; k += 1) {
      const i = row + Math.min(w - 1, Math.max(0, k)) * 4;
      s0 += src[i];
      s1 += src[i + 1];
      s2 += src[i + 2];
      s3 += src[i + 3];
    }
    for (let x = 0; x < w; x += 1) {
      const i = row + x * 4;
      tmp[i] = s0 / win;
      tmp[i + 1] = s1 / win;
      tmp[i + 2] = s2 / win;
      tmp[i + 3] = s3 / win;
      const leave = row + Math.max(0, x - r) * 4;
      const enter = row + Math.min(w - 1, x + r + 1) * 4;
      s0 += src[enter] - src[leave];
      s1 += src[enter + 1] - src[leave + 1];
      s2 += src[enter + 2] - src[leave + 2];
      s3 += src[enter + 3] - src[leave + 3];
    }
  }
  for (let x = 0; x < w; x += 1) {
    const col = x * 4;
    let s0 = 0;
    let s1 = 0;
    let s2 = 0;
    let s3 = 0;
    for (let k = -r; k <= r; k += 1) {
      const i = Math.min(h - 1, Math.max(0, k)) * w * 4 + col;
      s0 += tmp[i];
      s1 += tmp[i + 1];
      s2 += tmp[i + 2];
      s3 += tmp[i + 3];
    }
    for (let y = 0; y < h; y += 1) {
      const i = y * w * 4 + col;
      out[i] = s0 / win;
      out[i + 1] = s1 / win;
      out[i + 2] = s2 / win;
      out[i + 3] = s3 / win;
      const leave = Math.max(0, y - r) * w * 4 + col;
      const enter = Math.min(h - 1, y + r + 1) * w * 4 + col;
      s0 += tmp[enter] - tmp[leave];
      s1 += tmp[enter + 1] - tmp[leave + 1];
      s2 += tmp[enter + 2] - tmp[leave + 2];
      s3 += tmp[enter + 3] - tmp[leave + 3];
    }
  }
  return out;
}

/** 模块级复用画布（内存止血）：模糊 / 马赛克笔刷拖动时每帧都要中转画布，
 * 原实现每帧 createElement 两三张（其中一张是全图尺寸），释放全靠 GC，
 * 页面空闲时 GC 极少触发 → 原生内存无上限堆积（与岛 backdrop 采样同款
 * 机制）。这里按「大 / 小」两档复用同一张画布，尺寸变化才重设（重设即
 * 清空，各调用点都会全量覆盖，无残留问题）。 */
type ScratchCanvas = { canvas: HTMLCanvasElement | null; w: number; h: number };
const scratchBig: ScratchCanvas = { canvas: null, w: 0, h: 0 };
const scratchSmall: ScratchCanvas = { canvas: null, w: 0, h: 0 };

function scratchCtx(scratch: ScratchCanvas, w: number, h: number): CanvasRenderingContext2D | null {
  if (w < 1 || h < 1) return null;
  if (!scratch.canvas) scratch.canvas = document.createElement("canvas");
  if (scratch.w !== w || scratch.h !== h) {
    scratch.canvas.width = w;
    scratch.canvas.height = h;
    scratch.w = w;
    scratch.h = h;
  }
  return scratch.canvas.getContext("2d");
}

function drawOp(ctx: CanvasRenderingContext2D, op: Op, unit: number, quick = false) {
  ctx.save();
  ctx.lineCap = "round";
  ctx.lineJoin = "round";
  ctx.strokeStyle = op.color;
  ctx.fillStyle = op.color;
  ctx.lineWidth = Math.max(1, op.width);
  if (op.type === "rect") {
    ctx.strokeRect(op.x, op.y, op.w, op.h);
  } else if (op.type === "ellipse") {
    ctx.beginPath();
    ctx.ellipse(op.x + op.w / 2, op.y + op.h / 2, op.w / 2, op.h / 2, 0, 0, Math.PI * 2);
    ctx.stroke();
  } else if (op.type === "arrow") {
    drawArrow(ctx, op.x1, op.y1, op.x2, op.y2, op.width);
  } else if (op.type === "pen" || op.type === "marker") {
    if (op.points.length < 2) {
      ctx.restore();
      return;
    }
    ctx.globalAlpha = op.type === "marker" ? 0.36 : 1;
    ctx.lineWidth = op.type === "marker" ? op.width * 4.2 : op.width;
    ctx.beginPath();
    ctx.moveTo(op.points[0], op.points[1]);
    for (let i = 2; i < op.points.length; i += 2) {
      ctx.lineTo(op.points[i], op.points[i + 1]);
    }
    ctx.stroke();
  } else if (op.type === "text") {
    ctx.font = `600 ${Math.max(10, op.size)}px "Segoe UI", "Microsoft YaHei", sans-serif`;
    ctx.textBaseline = "middle";
    const lines = op.text.split("\n");
    lines.forEach((line, index) => {
      ctx.fillText(line, op.x, op.y + index * op.size * 1.3);
    });
  } else if (op.type === "number") {
    const r = Math.max(10, op.size * 0.62);
    ctx.beginPath();
    ctx.arc(op.x, op.y, r, 0, Math.PI * 2);
    ctx.fill();
    ctx.fillStyle = "#fff";
    ctx.font = `700 ${Math.max(9, r * 1.05)}px "Segoe UI", sans-serif`;
    ctx.textAlign = "center";
    ctx.textBaseline = "middle";
    ctx.fillText(String(op.n), op.x, op.y + 1);
  } else if (op.type === "mosaic" || op.type === "blur") {
    const x = Math.max(0, Math.floor(op.x));
    const y = Math.max(0, Math.floor(op.y));
    const w = Math.max(1, Math.floor(op.w));
    const h = Math.max(1, Math.floor(op.h));
    if (w < 2 || h < 2) {
      ctx.restore();
      return;
    }
    if (op.type === "mosaic") {
      const data = ctx.getImageData(x, y, w, h);
      const tctx = scratchCtx(scratchBig, w, h);
      if (!tctx) {
        ctx.restore();
        return;
      }
      tctx.putImageData(data, 0, 0);
      const block = Math.max(4, Math.round(14 * unit));
      const sw = Math.max(1, Math.ceil(w / block));
      const sh = Math.max(1, Math.ceil(h / block));
      const sctx = scratchCtx(scratchSmall, sw, sh);
      if (!sctx) {
        ctx.restore();
        return;
      }
      sctx.imageSmoothingEnabled = false;
      sctx.drawImage(tctx.canvas, 0, 0, sw, sh);
      ctx.imageSmoothingEnabled = false;
      ctx.drawImage(sctx.canvas, 0, 0, sw, sh, x, y, w, h);
    } else if (quick) {
      // 拖动中的草稿：整图缩小再放大，几毫秒出效果（和最终结果会有细微差别）。
      const source = ctx.canvas;
      const cw = source.width;
      const ch = source.height;
      const factor = Math.max(4, Math.min(12, Math.round(10 * unit)));
      const sctx = scratchCtx(
        scratchSmall,
        Math.max(1, Math.round(cw / factor)),
        Math.max(1, Math.round(ch / factor)),
      );
      const bctx = scratchCtx(scratchBig, cw, ch);
      if (sctx && bctx) {
        sctx.imageSmoothingEnabled = true;
        sctx.imageSmoothingQuality = "high";
        sctx.drawImage(source, 0, 0, cw, ch, 0, 0, sctx.canvas.width, sctx.canvas.height);
        bctx.imageSmoothingEnabled = true;
        bctx.imageSmoothingQuality = "high";
        bctx.drawImage(sctx.canvas, 0, 0, sctx.canvas.width, sctx.canvas.height, 0, 0, cw, ch);
        ctx.drawImage(bctx.canvas, x, y, w, h, x, y, w, h);
      }
    } else {
      // 模糊：不用 ctx.filter —— 部分 WKWebView 直接忽略它，画出来和原图
      // 一模一样（用户看到的"模糊没用"）。改成自己算两轮箱式模糊（近似
      // 高斯），再裁剪回选区；往外多取一圈像素，边缘也不会发虚。
      const radius = Math.max(3, Math.min(28, Math.round(8 * unit)));
      const pad = Math.ceil(radius);
      const cw = ctx.canvas.width;
      const ch = ctx.canvas.height;
      const sx = Math.max(0, x - pad);
      const sy = Math.max(0, y - pad);
      const sw = Math.min(cw - sx, w + pad * 2);
      const sh = Math.min(ch - sy, h + pad * 2);
      if (sw >= 2 && sh >= 2) {
        const img = ctx.getImageData(sx, sy, sw, sh);
        const once = boxBlur(img.data, sw, sh, radius);
        const twice = boxBlur(once, sw, sh, radius);
        const tctx = scratchCtx(scratchBig, sw, sh);
        if (tctx) {
          tctx.putImageData(new ImageData(twice, sw, sh), 0, 0);
          ctx.save();
          ctx.beginPath();
          ctx.rect(x, y, w, h);
          ctx.clip();
          ctx.drawImage(tctx.canvas, sx, sy);
          ctx.restore();
        }
      }
    }
  }
  ctx.restore();
}

type IconName =
  | Tool
  | "undo"
  | "redo"
  | "crop"
  | "window"
  | "ocr"
  | "translate"
  | "qr"
  | "pin"
  | "copy"
  | "save"
  | "download"
  | "close"
  | "scroll"
  | "full";

/** 按平台渲染一段快捷键：macOS 连写 ⌘C，其它平台 Ctrl + C 分键显示。 */
function Shortcut({ combo }: { combo: string }) {
  const parts = shortcutParts(combo);
  return (
    <>
      {parts.map((part, index) => (
        <Fragment key={`${part}-${index}`}>
          {index > 0 ? "+" : null}
          <kbd>{part}</kbd>
        </Fragment>
      ))}
    </>
  );
}

function ShotTranslationResult({
  original,
  translation,
  onCopy,
  onRetry,
}: {
  original: string;
  translation: ShotTranslation;
  onCopy: (text: string) => Promise<void>;
  onRetry: () => void;
}) {
  return (
    <>
      <div className="shot-translation-grid">
        <div className="shot-translation-pane">
          <span aria-hidden="true">识别原文</span>
          <textarea aria-label="识别原文" readOnly value={original} />
        </div>
        <div className="shot-translation-pane">
          <span aria-hidden="true">简体中文译文</span>
          {translation.state === "ready" ? (
            <textarea aria-label="简体中文译文" readOnly value={translation.text} />
          ) : translation.state === "loading" ? (
            <div className="shot-translation-status" role="status">
              正在翻译…
            </div>
          ) : (
            <div className="shot-translation-status" role="alert">
              {translation.message}
            </div>
          )}
        </div>
      </div>
      <div className="shot-modal-actions">
        <button type="button" className="shot-btn" onClick={() => void onCopy(original)}>
          复制原文
        </button>
        {translation.state === "ready" && (
          <button type="button" className="shot-btn primary" onClick={() => void onCopy(translation.text)}>
            复制译文
          </button>
        )}
        {translation.state === "error" && (
          <button type="button" className="shot-btn primary" onClick={onRetry}>
            重试翻译
          </button>
        )}
      </div>
    </>
  );
}

function ShotIcon({ name, size = 16 }: { name: IconName; size?: number }) {
  const paths: Record<IconName, ReactElement> = {
    cursor: <path d="m5 3 13 8-6 1.4L9.5 19 5 3Z" />,
    rect: <rect x="3.5" y="5" width="17" height="14" rx="2" />,
    ellipse: <ellipse cx="12" cy="12" rx="8.5" ry="7" />,
    arrow: <path d="m4 19 15-14M12 4h7v7" />,
    pen: <path d="m4 20 4.2-1 10.3-10.3a1.8 1.8 0 0 0 0-2.6l-.6-.6a1.8 1.8 0 0 0-2.6 0L5 15.8 4 20Zm10-13 3 3" />,
    marker: <path d="m5 17 7.7-12.3a1.7 1.7 0 0 1 2.4-.5l1.2.8a1.7 1.7 0 0 1 .5 2.4L9 19H5v-2Zm2.5 2H20" />,
    text: <path d="M5 5h14M12 5v14M8 19h8" />,
    number: (
      <>
        <circle cx="12" cy="12" r="8.5" />
        <path d="M10 9.5 12 8v8M10.5 16h3" />
      </>
    ),
    mosaic: (
      <>
        <rect x="4" y="4" width="6" height="6" rx="1" />
        <rect x="14" y="4" width="6" height="6" rx="1" />
        <rect x="4" y="14" width="6" height="6" rx="1" />
        <rect x="14" y="14" width="6" height="6" rx="1" />
      </>
    ),
    blur: (
      <>
        <circle cx="12" cy="12" r="8" />
        <path d="M8 12a4 4 0 0 1 8 0M10 15h4" />
      </>
    ),
    undo: <path d="M9 7 4 12l5 5M5 12h8a6 6 0 0 1 6 6" />,
    redo: <path d="m15 7 5 5-5 5M19 12h-8a6 6 0 0 0-6 6" />,
    crop: <path d="M7 3v14h14M3 7h14v14" />,
    window: (
      <>
        <rect x="3" y="5" width="18" height="14" rx="2.4" />
        <path d="M3 9.5h18" />
      </>
    ),
    ocr: (
      <>
        <path d="M4 8V5.5A1.5 1.5 0 0 1 5.5 4H8M16 4h2.5A1.5 1.5 0 0 1 20 5.5V8M20 16v2.5a1.5 1.5 0 0 1-1.5 1.5H16M8 20H5.5A1.5 1.5 0 0 1 4 18.5V16" />
        <path d="M8 9h8M8 12h5M8 15h7" />
      </>
    ),
    translate: <path d="M3 5h12M9 3v2m4 0c0 5-3 9-9 12m2-9c1 3 3 5 6 7m1 6 4-10 4 10m-6.8-3h5.6" />,
    qr: (
      <>
        <rect x="4" y="4" width="6" height="6" rx="1" />
        <rect x="14" y="4" width="6" height="6" rx="1" />
        <rect x="4" y="14" width="6" height="6" rx="1" />
        <path d="M14 14h2v2h-2zM18 14h2v2M14 18h2v2h2v-2h2v2" />
      </>
    ),
    pin: <path d="M9 4h6l-1 5 4 4-1.5 1.5L12 11l-4.5 3.5L6 13l4-4 8 18" />,
    copy: (
      <>
        <rect x="8.5" y="8.5" width="11.5" height="11.5" rx="2" />
        <path d="M15.5 5.5A2 2 0 0 0 13.5 3.5H5.8a2 2 0 0 0-2 2v8.1a2 2 0 0 0 2 2" />
      </>
    ),
    save: (
      <>
        <path d="M5 4h11l3 3v13H5z" />
        <path d="M8 4v6h8V4M8 20v-6h8v6" />
      </>
    ),
    download: (
      <>
        <path d="M12 4v10" />
        <path d="m8 10.5 4 4 4-4" />
        <path d="M5 19h14" />
      </>
    ),
    close: <path d="m6 6 12 12M18 6 6 18" />,
    scroll: (
      <>
        <rect x="5" y="3.5" width="14" height="17" rx="2" />
        <path d="M12 7v8M9 12l3 3 3-3" />
      </>
    ),
    full: (
      <>
        <path d="M4 9V5a1 1 0 0 1 1-1h4M15 4h4a1 1 0 0 1 1 1v4M20 15v4a1 1 0 0 1-1 1h-4M9 20H5a1 1 0 0 1-1-1v-4" />
      </>
    ),
  };
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.7"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      {paths[name]}
    </svg>
  );
}
