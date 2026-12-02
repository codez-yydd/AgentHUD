import { invoke } from "@tauri-apps/api/core";
import { listen, type UnlistenFn } from "@tauri-apps/api/event";
import { IS_TAURI } from "../island/api";
import {
  mockAudioDevices,
  mockDesktop,
  mockFfmpegStatus,
  mockHistory,
  mockMonitor,
  mockOcr,
  mockPin,
  mockQr,
  mockRecordExport,
  mockRecordMedia,
  mockRecordStart,
  mockRecordState,
  mockScroll,
  mockSession,
  mockShotSettings,
  mockWindows,
} from "./mock";
import type {
  AudioDevice,
  FfmpegDownloadProgress,
  FfmpegStatus,
  OcrResult,
  PinData,
  QrResult,
  RecordOptions,
  RecordStarted,
  RecordState,
  ScrollResult,
  ShotHistoryItem,
  ShotMonitor,
  ShotRect,
  ShotScreen,
  ShotSession,
  ShotSettings,
  ShotWindow,
} from "./types";

function delay<T>(value: T, ms = 80): Promise<T> {
  return new Promise((resolve) => window.setTimeout(() => resolve(value), ms));
}

export async function listShotMonitors(): Promise<ShotMonitor[]> {
  if (!IS_TAURI) return delay([mockMonitor]);
  return invoke<ShotMonitor[]>("shot_monitors");
}

export async function getShotSettings(): Promise<ShotSettings> {
  if (!IS_TAURI) return delay(mockShotSettings);
  return invoke<ShotSettings>("shot_settings");
}

export async function setShotSettings(settings: ShotSettings): Promise<ShotSettings> {
  if (!IS_TAURI) {
    Object.assign(mockShotSettings, settings);
    return delay(settings);
  }
  return invoke<ShotSettings>("shot_set_settings", { settings });
}

export async function startShot(
  mode: "region" | "full" | "window" | "scroll" | "record",
  delaySec: number,
  monitor?: number
): Promise<number> {
  if (!IS_TAURI) return delay(1);
  return invoke<number>("shot_start", { mode, delaySec, monitor: monitor ?? null });
}

export async function editShotFile(path: string): Promise<number> {
  if (!IS_TAURI) return delay(1);
  return invoke<number>("shot_edit_file", { path });
}

export async function getShotSession(id: number): Promise<ShotSession> {
  if (!IS_TAURI) {
    const params = new URLSearchParams(window.location.search);
    const mode =
      params.get("edit") === "1" ? "edit" : params.get("window") === "1" ? "window" : "region";
    return delay(mockSession(mode), 30);
  }
  return invoke<ShotSession>("shot_session", { id });
}

/** 覆盖层里可点选的窗口列表（macOS 走 CoreGraphics，其它平台为空）。 */
export async function getShotWindows(id: number): Promise<ShotWindow[]> {
  if (!IS_TAURI) return delay(mockWindows, 20);
  return invoke<ShotWindow[]>("shot_windows", { id });
}

/** 原始 PNG 字节；Tauri raw IPC 返回 ArrayBuffer。 */
export async function getSessionImage(id: number, monitorIndex?: number): Promise<ArrayBuffer> {
  if (!IS_TAURI) {
    const session = mockSession("edit");
    return fetch(session.image ?? "").then((response) => response.arrayBuffer());
  }
  return invoke<ArrayBuffer>("shot_session_image", { id, monitorIndex });
}

export function getCursorScreen(id: number): Promise<ShotScreen | null> {
  return invoke("shot_cursor_screen", { id });
}

export function activateShotScreen(id: number, monitorIndex: number): Promise<boolean> {
  return invoke("shot_activate_screen", { id, monitorIndex });
}

export async function shotReady(id: number): Promise<void> {
  if (!IS_TAURI) return delay(undefined, 20);
  return invoke("shot_ready", { id });
}

export async function markPainted(id: number): Promise<void> {
  if (!IS_TAURI) return;
  return invoke("shot_mark_painted", { id });
}

/** 打开截图页时预热覆盖窗口（WebView 提前建好，首次截图不再冷启动）。 */
export async function prewarmShot(): Promise<void> {
  if (!IS_TAURI) return;
  try {
    await invoke("shot_prewarm");
  } catch {
    /* 预热失败不影响后续正常截图 */
  }
}

export async function closeShot(): Promise<void> {
  if (!IS_TAURI) return delay(undefined, 10);
  return invoke("shot_close");
}

export async function scrollShot(id: number, rect: ShotRect): Promise<ScrollResult> {
  if (!IS_TAURI) {
    return delay(
      mockScroll(mockDesktop(), Math.round(rect.width), Math.round(rect.height)),
      500
    );
  }
  return invoke<ScrollResult>("shot_scroll", { id, rect });
}

/** 开始录屏：覆盖层会被挪出屏幕，右下角浮出录制条。 */
export async function startRecord(
  id: number,
  rect: ShotRect,
  options: RecordOptions
): Promise<RecordStarted> {
  if (!IS_TAURI) return mockRecordStart(options.format);
  return invoke<RecordStarted>("shot_record_start", { id, rect, options });
}

/** 录制条轮询：已录时长 / 是否结束 / 结果。 */
export async function getRecordState(recordId: number): Promise<RecordState> {
  if (!IS_TAURI) return mockRecordState(recordId);
  return invoke<RecordState>("shot_record_state", { recordId });
}

export async function stopRecord(recordId: number): Promise<void> {
  if (!IS_TAURI) return delay(undefined, 10);
  return invoke("shot_record_stop", { recordId });
}

/** 枚举音频输入设备（Windows MP4 的麦克风下拉）。ffmpeg 未就位时后端返回
 *  中文错误，调用方据此展示下载引导。 */
export async function recordAudioDevices(): Promise<AudioDevice[]> {
  if (!IS_TAURI) return mockAudioDevices();
  return invoke<AudioDevice[]>("shot_record_audio_devices");
}

/** ffmpeg 是否就位（决定显示下载引导还是麦克风下拉）。 */
export async function ffmpegStatus(): Promise<FfmpegStatus> {
  if (!IS_TAURI) return mockFfmpegStatus();
  return invoke<FfmpegStatus>("shot_record_ffmpeg_status");
}

/** 确保 ffmpeg 就位：缺失时按需下载，进度经 onFfmpegDownload 推送。 */
export async function ensureFfmpeg(): Promise<FfmpegStatus> {
  if (!IS_TAURI) return mockFfmpegStatus();
  return invoke<FfmpegStatus>("shot_record_ensure_ffmpeg");
}

/** ffmpeg 下载进度（下载期间持续推送，done/error 后不再推）。 */
export function onFfmpegDownload(
  handler: (progress: FfmpegDownloadProgress) => void
): () => void {
  if (!IS_TAURI) return () => {};
  let unlisten: UnlistenFn | null = null;
  let dead = false;
  listen<FfmpegDownloadProgress>("zbar://ffmpeg-download", (event) => handler(event.payload))
    .then((fn) => {
      if (dead) fn();
      else unlisten = fn;
    })
    .catch(() => {});
  return () => {
    dead = true;
    if (unlisten) unlisten();
  };
}

/** 录制结束后把录制条原地放大成预览窗。 */
export async function previewRecord(recordId: number): Promise<void> {
  if (!IS_TAURI) return delay(undefined, 10);
  return invoke("shot_record_preview", { recordId });
}

/** 预览窗要播放的媒体路径（已放进 asset 协议白名单）。 */
export async function recordSrc(recordId: number): Promise<string> {
  if (!IS_TAURI) return delay("");
  return invoke<string>("shot_record_src", { recordId });
}

/** asset 协议播不了时的兜底：直接拿字节做 blob URL。 */
export async function recordMedia(recordId: number): Promise<ArrayBuffer> {
  if (!IS_TAURI) return mockRecordMedia();
  return invoke<ArrayBuffer>("shot_record_media", { recordId });
}

/** GIF 改帧率：后端按新帧率重新编码，返回最新状态。 */
export async function setGifFps(recordId: number, fps: number): Promise<RecordState> {
  if (!IS_TAURI) return delay({ ...(await mockRecordState(recordId)), gifFps: fps }, 60);
  return invoke<RecordState>("shot_record_gif_fps", { recordId, fps });
}

/** 复制 / 下载，`startMs`~`endMs` 是裁剪区间。 */
export async function exportRecord(
  recordId: number,
  startMs: number,
  endMs: number,
  action: "copy" | "save"
): Promise<string | null> {
  if (!IS_TAURI) return mockRecordExport(action);
  return invoke<string | null>("shot_record_export", { recordId, startMs, endMs, action });
}

/** 关闭预览窗并收掉截图会话。 */
export async function closeRecord(recordId: number): Promise<void> {
  if (!IS_TAURI) return delay(undefined, 10);
  return invoke("shot_record_close", { recordId });
}

/** 取消录制（或录制出错）：收起录制窗，覆盖层回到原位并提示原因。 */
export async function cancelRecord(recordId: number, message = ""): Promise<void> {
  if (!IS_TAURI) return delay(undefined, 10);
  return invoke("shot_record_cancel", { recordId, message });
}

/** 录制中出错：后端把原因推回覆盖层，由它弹提示。 */
export function onRecordError(handler: (message: string) => void): () => void {
  if (!IS_TAURI) return () => {};
  let unlisten: UnlistenFn | null = null;
  let dead = false;
  listen<string>("zbar://shot-record-error", (event) => handler(event.payload))
    .then((fn) => {
      if (dead) fn();
      else unlisten = fn;
    })
    .catch(() => {});
  return () => {
    dead = true;
    if (unlisten) unlisten();
  };
}

export async function saveShot(dataUrl: string, format?: string): Promise<ShotHistoryItem> {
  if (!IS_TAURI) {
    const item = mockHistory()[0];
    return delay(item, 220);
  }
  return invoke<ShotHistoryItem>("shot_save", { dataUrl, format: format ?? null });
}

/** 另存为：弹系统保存对话框；用户取消返回 null。 */
export async function saveShotAs(
  dataUrl: string,
  format?: string
): Promise<ShotHistoryItem | null> {
  if (!IS_TAURI) {
    return delay(mockHistory()[0], 220);
  }
  return invoke<ShotHistoryItem | null>("shot_save_as", { dataUrl, format: format ?? null });
}

/** 复制截图：入参是 canvas.toBlob 出来的 PNG 原始字节，经 Tauri raw IPC
 *  直达后端，省掉 base64 编码 + 大字符串过桥的开销。 */
export async function copyShot(pngBytes: Uint8Array): Promise<void> {
  if (!IS_TAURI) return delay(undefined, 100);
  return invoke("shot_copy", pngBytes);
}

/** Windows 剪贴板同时需要 PNG 和位图。复用画布已有的 RGBA，免去后端 PNG 转码。 */
export function copyShotBitmap(pixels: ImageData, png: Uint8Array): Promise<void> {
  const { width, height, data } = pixels;
  const packet = new Uint8Array(12 + png.length + data.length);
  const header = new DataView(packet.buffer);
  header.setUint32(0, width, true);
  header.setUint32(4, height, true);
  header.setUint32(8, png.length, true);
  packet.set(png, 12);
  packet.set(data, 12 + png.length);
  return invoke("shot_copy_bitmap", packet);
}

/** data URL 转 PNG 字节（fetch 异步解码，不阻塞主线程）：给手里只有
 *  dataUrl 的调用方（贴图窗复制）接上 raw IPC 的复制通道。 */
export async function dataUrlToPngBytes(dataUrl: string): Promise<Uint8Array> {
  const blob = await (await fetch(dataUrl)).blob();
  return new Uint8Array(await blob.arrayBuffer());
}

export async function copyText(text: string): Promise<void> {
  if (!IS_TAURI) {
    await navigator.clipboard.writeText(text);
    return delay(undefined, 30);
  }
  return invoke("shot_copy_text", { text });
}

export async function listShotHistory(limit = 12): Promise<ShotHistoryItem[]> {
  if (!IS_TAURI) return delay(mockHistory());
  return invoke<ShotHistoryItem[]>("shot_history", { limit });
}

export async function copyShotFile(path: string): Promise<void> {
  if (!IS_TAURI) return delay(undefined, 100);
  return invoke("shot_copy_file", { path });
}

export async function pinShotFile(path: string): Promise<PinData> {
  if (!IS_TAURI) return delay(mockPin(mockDesktop(), 1600, 1000), 150);
  return invoke<PinData>("shot_pin_file", { path });
}

export async function deleteShot(path: string): Promise<void> {
  if (!IS_TAURI) return delay(undefined, 100);
  return invoke("shot_delete", { path });
}

export async function openShot(path: string): Promise<void> {
  if (!IS_TAURI) return delay(undefined, 50);
  return invoke("shot_open", { path });
}

export async function openShotFolder(): Promise<void> {
  if (!IS_TAURI) return delay(undefined, 20);
  return invoke("shot_open_folder");
}

export async function pinShot(dataUrl: string): Promise<PinData> {
  if (!IS_TAURI) {
    return delay(mockPin(dataUrl, 1600, 1000), 150);
  }
  return invoke<PinData>("shot_pin", { dataUrl });
}

export async function getPinData(id: number): Promise<PinData> {
  if (!IS_TAURI) {
    return delay(mockPin(mockDesktop(), 1600, 1000), 30);
  }
  return invoke<PinData>("shot_pin_data", { id });
}

export async function closePin(id: number): Promise<void> {
  if (!IS_TAURI) return delay(undefined, 20);
  return invoke("shot_pin_close", { id });
}

export async function ocrShot(source: ImageData | string): Promise<OcrResult> {
  if (!IS_TAURI) return delay(mockOcr(), 400);
  if (typeof source === "string") {
    return invoke<OcrResult>("shot_ocr", { dataUrl: source });
  }
  const { width, height, data } = source;
  const packet = new Uint8Array(8 + data.byteLength);
  const header = new DataView(packet.buffer);
  header.setUint32(0, width, true);
  header.setUint32(4, height, true);
  packet.set(data, 8);
  return invoke<OcrResult>("shot_ocr_pixels", packet);
}

export async function qrShot(dataUrl: string): Promise<QrResult> {
  if (!IS_TAURI) return delay(mockQr(), 400);
  return invoke<QrResult>("shot_qr", { dataUrl });
}

export function onShotSaved(handler: (item: ShotHistoryItem) => void): () => void {
  if (!IS_TAURI) return () => {};
  let unlisten: UnlistenFn | null = null;
  let dead = false;
  listen<ShotHistoryItem>("zbar://shot-saved", (event) => handler(event.payload))
    .then((fn) => {
      if (dead) fn();
      else unlisten = fn;
    })
    .catch(() => {});
  return () => {
    dead = true;
    if (unlisten) unlisten();
  };
}
