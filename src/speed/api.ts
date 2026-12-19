/**
 * 速度悬浮窗命令封装：Tauri 内走真实 Rust 命令（speed_hud.rs）；浏览器预览走
 * `preview.ts` 夹具（只用于开发截图 / 验证，不会进入 Tauri 分支）。
 */
import { invoke } from "@tauri-apps/api/core";
import { listen, type UnlistenFn } from "@tauri-apps/api/event";
import type {
  CharacterSourceAdapter,
  SpeedCharacterPack,
  SpeedHudConfig,
  SpeedHudSnapshot,
} from "./types";
import {
  IS_TAURI,
  createPreviewConfig,
  createPreviewSnapshot,
  previewAdapter,
} from "./preview";

export const SPEED_HUD_CONFIG_EVENT = "zbar://speed-hud-config";

let previewConfig: SpeedHudConfig | null = null;

export async function getSpeedHudConfig(): Promise<SpeedHudConfig> {
  if (IS_TAURI) return invoke<SpeedHudConfig>("get_speed_hud_config");
  if (!previewConfig) previewConfig = createPreviewConfig();
  return { ...previewConfig };
}

export async function previewSpeedHudZoom(zoom: number): Promise<void> {
  if (IS_TAURI) await invoke("preview_speed_hud_zoom", { zoom });
}

export async function setSpeedHudConfig(config: SpeedHudConfig): Promise<SpeedHudConfig> {
  if (IS_TAURI) return invoke<SpeedHudConfig>("set_speed_hud_config", { config });
  previewConfig = { ...config };
  return { ...config };
}

export async function getSpeedHudSnapshot(): Promise<SpeedHudSnapshot> {
  if (IS_TAURI) return invoke<SpeedHudSnapshot>("get_speed_hud_snapshot");
  return createPreviewSnapshot();
}

export async function listSpeedCharacters(): Promise<SpeedCharacterPack[]> {
  if (IS_TAURI) return invoke<SpeedCharacterPack[]>("list_speed_characters");
  return previewAdapter.listPacks();
}

export async function loadSpeedCharacterRig(packId: string, pose: string): Promise<unknown> {
  if (IS_TAURI) return invoke<unknown>("speed_character_rig", { packId, pose });
  return previewAdapter.loadRig(packId, pose);
}

export async function loadSpeedCharacterAtlas(packId: string, pose: string): Promise<ArrayBuffer> {
  if (IS_TAURI) {
    const reply = await invoke<ArrayBuffer | Uint8Array | number[]>("speed_character_atlas", { packId, pose });
    if (reply instanceof ArrayBuffer) return reply;
    if (ArrayBuffer.isView(reply)) {
      return reply.buffer.slice(reply.byteOffset, reply.byteOffset + reply.byteLength) as ArrayBuffer;
    }
    if (Array.isArray(reply)) return new Uint8Array(reply).buffer;
    throw new Error("atlas 响应格式非法");
  }
  return previewAdapter.loadAtlas(packId, pose);
}

export async function loadSpeedLocalImage(path: string): Promise<string> {
  if (IS_TAURI) return invoke<string>("speed_local_image_data", { path });
  throw new Error("浏览器预览不支持本地自选图");
}

export function characterAdapter(): CharacterSourceAdapter {
  return {
    listPacks: listSpeedCharacters,
    loadRig: loadSpeedCharacterRig,
    loadAtlas: loadSpeedCharacterAtlas,
  };
}

/** 监听 Rust 配置热更新（模式/固定角色/穿透等变化即时生效）。 */
export async function onSpeedHudConfig(cb: (config: SpeedHudConfig) => void): Promise<UnlistenFn> {
  if (!IS_TAURI) return () => {};
  return listen<SpeedHudConfig>(SPEED_HUD_CONFIG_EVENT, (event) => {
    if (event.payload) cb(event.payload);
  });
}

export { IS_TAURI };

export async function installSpeedCharacter(id: string, locale: "zh" | "en"): Promise<void> {
  return invoke("install_speed_character", { id, locale });
}

export async function onPackChange(callback: () => void): Promise<UnlistenFn> {
  return IS_TAURI ? listen("zbar://speed-packs-changed", callback) : () => {};
}
