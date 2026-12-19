/**
 * 浏览器预览 / 截图验证夹具（仅当不在 Tauri WebView 内运行时启用）。
 * 生产窗口不会走这里：Tauri 环境 IS_TAURI=true，全部数据经 Rust 真实命令。
 *
 * URL 参数（验证用）：
 *   mode=dashboard|character       初始模式
 *   pack=gpt|<packId>|auto         固定角色包（auto = 自动跟随最快模型）
 *   pose=idle|cruise|boost|...     强制姿势（验证本地 rig 各档位）
 *   state=live|idle|mixed          速度数据形态
 *   tps=168.4                      等比缩放总速度（保持各模型占比）
 *   lang=zh|en                     界面语言
 *   freeze=<ms>                    冻结动画时钟（确定性多帧截图；缺省按真实时钟播放）
 *   packs=0                        不加载本地角色包（验证空库）
 */
import type {
  CharacterSourceAdapter,
  SpeedCharacterPack,
  SpeedHudConfig,
  SpeedHudModel,
  SpeedHudSnapshot,
} from "./types";

export const IS_TAURI =
  typeof window !== "undefined" &&
  typeof (window as unknown as Record<string, unknown>).__TAURI_INTERNALS__ === "object";

export function previewParams(): URLSearchParams {
  if (typeof window === "undefined") return new URLSearchParams();
  return new URLSearchParams(window.location.search);
}

export function createPreviewConfig(): SpeedHudConfig {
  const q = previewParams();
  const mode = q.get("mode") === "character" ? "character" : "dashboard";
  const pack = q.get("pack");
  const pin = pack && pack !== "auto" ? pack : null;
  return {
    enabled: true,
    mode,
    pin,
    extraDirs: [],
    customImage: null,
    clickThrough: q.get("passthrough") === "1",
    zoom: 1,
    pos: null,
  };
}

const DEMO_MODELS: Omit<SpeedHudModel, "lastEndMs" | "ttftMs">[] = [
  { modelId: "deepseek-v4.1-flash", provider: "opencode-go", source: "dsh", tps: 118.6, measuredTps: 64.2, estimatedTps: 54.4, estimated: true, streams: 3, sessions: 2, generation: true },
  { modelId: "gpt-6.3-astra", provider: "codex", source: "codex", tps: 46.2, measuredTps: 46.2, estimatedTps: 0, estimated: false, streams: 2, sessions: 2, generation: true },
  { modelId: "claude-opus-4-5", provider: "anthropic", source: "claude", tps: 31.8, measuredTps: 31.8, estimatedTps: 0, estimated: false, streams: 1, sessions: 1, generation: true },
  { modelId: "gemini-3-pro", provider: "google", source: "gemini", tps: 22.4, measuredTps: 22.4, estimatedTps: 0, estimated: false, streams: 1, sessions: 1, generation: true },
  { modelId: "qwen3.6-max", provider: "dashscope", source: "opencode", tps: 15.1, measuredTps: 15.1, estimatedTps: 0, estimated: false, streams: 1, sessions: 1, generation: false },
];

export function createPreviewSnapshot(nowMs = Date.now()): SpeedHudSnapshot {
  const q = previewParams();
  const state = q.get("state") ?? "live";
  const idle = state === "idle";
  const t0 = nowMs;
  const tpsRaw = q.get("tps");
  const scaleParam = tpsRaw != null && tpsRaw !== "" ? Number(tpsRaw) : NaN;
  const rawTotal = DEMO_MODELS.reduce((a, m) => a + m.tps, 0);
  const scale = Number.isFinite(scaleParam) && scaleParam >= 0 ? scaleParam / rawTotal : 1;
  const models: SpeedHudModel[] = idle
    ? []
    : DEMO_MODELS.map((m, i) => ({
        ...m,
        tps: m.tps * scale,
        measuredTps: m.measuredTps * scale,
        estimatedTps: m.estimatedTps * scale,
        lastEndMs: t0 - i * 300,
        ttftMs: [420, 880, 1240, 530, 690][i],
      }));
  const totalTps = models.reduce((a, m) => a + m.tps, 0);
  const estimated = models.some((m) => m.estimated);
  const ttftSamples = idle ? 0 : 23;
  const today = {
    tokens: 1_284_930,
    cost: 6.42,
    currency: // 让预览同时覆盖 USD / CNY：默认 CNY，?cur=USD 切换
      "CNY",
    updatedAt: t0 - 1000,
  };
  const cur = q.get("cur");
  if (cur === "USD") {
    today.cost = 0.89;
    today.currency = "USD";
  }
  const reset = t0 + 2 * 3600_000 + 32 * 60_000;
  return {
    ts: t0,
    network:q.has("network") ? { status:q.get("network") || "ws", devices:[
      {id:"desktop",name:"Desktop",local:true,estimated:false,included:true,tps:totalTps*.4},
      {id:"laptop",name:"Laptop",local:false,estimated:true,included:true,tps:totalTps*.6},
    ]} : null,
    windowMs: 3000,
    totalTps,
    outputUsdPerSec: idle ? null : totalTps * 0.000012,
    estimated,
    activeStreams: idle ? 0 : 8,
    activeSessions: idle ? 0 : 5,
    models,
    performance: {
      ttftAvgMs: idle ? null : 612,
      ttftMinMs: idle ? null : 240,
      ttftSamples,
      activeRequests: idle ? 0 : 8,
      activeSessions: idle ? 0 : 5,
      peakModelTps: idle ? null : Math.max(0, ...models.map((m) => m.tps)),
    },
    today,
    quota: {
      ts: t0 - 5000,
      agents: [
        {
          id: "codex", source: "codex", plan: "Plus",
          quotas: [
            { key: "hour5", labelZh: "5h", labelEn: "5h", usedPct: 62, resetAt: reset },
            { key: "weekly", labelZh: "每周", labelEn: "wk", usedPct: 38, resetAt: t0 + 4 * 86400_000 + 7 * 3600_000 },
          ],
        },
        {
          id: "claude", source: "claude", plan: "Max",
          quotas: [
            { key: "hour5", labelZh: "5h", labelEn: "5h", usedPct: 24, resetAt: t0 + 1 * 3600_000 + 12 * 60_000 },
            { key: "weekly", labelZh: "每周", labelEn: "wk", usedPct: 51, resetAt: t0 + 5 * 86400_000 },
          ],
        },
        {
          id: "zai", source: "zai", plan: "Pro",
          quotas: [
            { key: "hour5", labelZh: "5h", labelEn: "5h", usedPct: 71, resetAt: t0 + 3 * 3600_000 + 5 * 60_000 },
          ],
        },
        {
          id: "dsh", source: "dsh", quotas: [],
          balance: { amount: 23.86, currency: "CNY" },
        },
        ...(q.get("subscriptions")==="many" ? [
          {id:"codex-2",source:"codex",account:"second@example.com",plan:"Pro",quotas:[
            {key:"weekly",labelZh:"每周",labelEn:"wk",usedPct:91,resetAt:reset},
          ]},
          {id:"opencodego",source:"opencodego",status:"unavailable",quotas:[]},
          {id:"gemini",source:"gemini",status:"usage",quotas:[]},
        ] : []),
      ],
    },
  };
}

/** 浏览器预览：从验证用静态服务的 `/__characters` 只读加载真实本地角色包。 */
export const previewCharacterAdapter: CharacterSourceAdapter = {
  async listPacks() {
    if (previewParams().get("packs") === "0") return [];
    try {
      const res = await fetch("/__characters/index.json", { cache: "no-store" });
      if (!res.ok) return [];
      const list = (await res.json()) as SpeedCharacterPack[];
      return Array.isArray(list) ? list : [];
    } catch {
      return [];
    }
  },
  async loadRig(packId, pose) {
    const res = await fetch(
      `/__characters/${encodeURIComponent(packId)}/poses/${encodeURIComponent(pose)}/rig.json`,
      { cache: "force-cache" }
    );
    if (!res.ok) throw new Error(`rig ${packId}/${pose}: HTTP ${res.status}`);
    return res.json();
  },
  async loadAtlas(packId, pose) {
    const res = await fetch(
      `/__characters/${encodeURIComponent(packId)}/poses/${encodeURIComponent(pose)}/atlas.png`,
      { cache: "force-cache" }
    );
    if (!res.ok) throw new Error(`atlas ${packId}/${pose}: HTTP ${res.status}`);
    return res.arrayBuffer();
  },
};

export { previewCharacterAdapter as previewAdapter };
