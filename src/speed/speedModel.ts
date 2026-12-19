/**
 * 速度悬浮窗纯逻辑：速度档位、Pose 切换防抖、最快模型 / 手选固定角色解析。
 * 不依赖 React / Tauri，可被 Node 测试直接 import。
 */
import type {
  PoseBand,
  SpeedCharacterPack,
  SpeedHudModel,
  SpeedHudSnapshot,
} from "./types";
import {
  AGENT_VENDOR,
  VENDORS,
  packMatchesVendor,
  resolveVendor,
  vendorForPack,
  getVendor,
  type VendorDef,
} from "./vendors";

export const POSE_BANDS: PoseBand[] = ["idle", "cruise", "boost", "overdrive", "redline"];

/**
 * 速度档位阈值（tok/s，近 3 秒并发窗口）。本项目自定的展示阈值：
 *   idle < 0.75（或无活跃流）→ cruise < 28 → boost < 80 → overdrive < 170 → redline ≥ 170。
 * 档位只决定播放哪个本地 pose / 光效强度，不改变任何速度数字。
 */
export const BAND_THRESHOLDS = { cruise: 0.75, boost: 28, overdrive: 80, redline: 170 } as const;

export function bandForTps(tps: number, active: boolean): PoseBand {
  if (!active || !Number.isFinite(tps) || tps < BAND_THRESHOLDS.cruise) return "idle";
  if (tps < BAND_THRESHOLDS.boost) return "cruise";
  if (tps < BAND_THRESHOLDS.overdrive) return "boost";
  if (tps < BAND_THRESHOLDS.redline) return "overdrive";
  return "redline";
}

/** 档位 0..1 的连续强度（给仪表盘 / 光效用）。170+ tok/s 到顶。 */
export function intensityForTps(tps: number): number {
  if (!Number.isFinite(tps) || tps <= 0) return 0;
  // 低段拉伸一点，高段平滑饱和
  const x = Math.min(1, tps / 200);
  return Math.pow(x, 0.72);
}

/**
 * 目标档位没有 pose 时取「不高于目标档位的最近可用档」；再没有则取任意可用档
 * （优先 idle）。与上游「A band without a pose uses the nearest lower band」一致。
 */
export function pickAvailablePose(available: readonly string[], target: PoseBand): string {
  const set = new Set(available);
  if (set.has(target)) return target;
  const targetIdx = POSE_BANDS.indexOf(target);
  for (let i = targetIdx - 1; i >= 0; i--) {
    if (set.has(POSE_BANDS[i])) return POSE_BANDS[i];
  }
  for (let i = targetIdx + 1; i < POSE_BANDS.length; i++) {
    if (set.has(POSE_BANDS[i])) return POSE_BANDS[i];
  }
  return available[0] ?? "idle";
}

/** 速度显示平滑：目标 > 0 时指数逼近；空闲/归零时立刻归零（空闲归零口径）。 */
export class SpeedSmoother {
  value = 0;
  private readonly tauMs: number;

  constructor(tauMs = 380) {
    this.tauMs = tauMs;
  }

  update(target: number, dtMs: number): number {
    if (!Number.isFinite(target) || target <= 0) {
      this.value = 0;
      return 0;
    }
    const dt = Math.max(0, Math.min(dtMs, 2000));
    const alpha = 1 - Math.exp(-dt / this.tauMs);
    this.value += (target - this.value) * alpha;
    if (Math.abs(this.value - target) < 0.03) this.value = target;
    return this.value;
  }

  reset(): void {
    this.value = 0;
  }
}

/**
 * 姿势切换导演：升档确认 350ms、降档确认 1100ms（避免阈值附近抖动），
 * 归零/idle 600ms 确认（保持“空闲归零”响应同时不抖）。只决定目标 pose key，
 * 真正的 rig+atlas 切换由播放器在资源加载完成后原子提交。
 */
export class PoseDirector {
  private band: PoseBand;
  private candidate: PoseBand;
  private candidateSince: number;

  constructor(initial: PoseBand = "idle") {
    this.band = initial;
    this.candidate = initial;
    this.candidateSince = 0;
  }

  get current(): PoseBand {
    return this.band;
  }

  update(target: PoseBand, nowMs: number): PoseBand {
    if (target === this.band) {
      this.candidate = target;
      this.candidateSince = nowMs;
      return this.band;
    }
    if (target !== this.candidate) {
      this.candidate = target;
      this.candidateSince = nowMs;
      return this.band;
    }
    const curIdx = POSE_BANDS.indexOf(this.band);
    const nextIdx = POSE_BANDS.indexOf(target);
    const dwell = target === "idle" ? 600 : nextIdx > curIdx ? 350 : 1100;
    if (nowMs - this.candidateSince >= dwell) {
      this.band = target;
    }
    return this.band;
  }

  /** 强制立即切换（例如预览参数 / 用户换了角色包）。 */
  force(band: PoseBand, nowMs: number): PoseBand {
    this.band = band;
    this.candidate = band;
    this.candidateSince = nowMs;
    return band;
  }
}

/** 当前最快活跃模型（快照已按 tps 降序；这里防御性再挑一次）。 */
export function fastestModel(snapshot: SpeedHudSnapshot | null | undefined): SpeedHudModel | null {
  if (!snapshot || !snapshot.models?.length) return null;
  let best: SpeedHudModel | null = null;
  for (const m of snapshot.models) {
    if (!(m.tps > 0)) continue;
    if (!best || m.tps > best.tps) best = m;
  }
  return best;
}

/** 最快模型对应厂商：优先 fastest.modelId/provider；无活跃模型返回 null。 */
export function fastestVendor(snapshot: SpeedHudSnapshot | null | undefined, vendors = VENDORS): VendorDef | null {
  const m = fastestModel(snapshot);
  if (!m) return null;
  return resolveVendor(m.modelId, m.provider, vendors);
}

/** 解释 pin 字符串：vendor.id / vendor.packId / manifest vendor 键 / 本地 pack id。 */
export function resolvePinnedVendor(pin: string | null | undefined, vendors = VENDORS): VendorDef | null {
  if (!pin) return null;
  const p = pin.trim().toLowerCase();
  const direct = vendors.find(
    (v) => v.id === p || v.packId === p || v.manifestVendors.includes(p)
  );
  return direct ?? null;
}

export interface CharacterChoice {
  /** 本地 Agent Speed 角色包（首次使用时可能尚未安装）。 */
  pack: SpeedCharacterPack | null;
  vendor: VendorDef;
  /** 是否由手选固定驱动（true）还是跟随最快模型（false）。 */
  pinned: boolean;
}

/** Resolve the pack independently of whether its archive is installed yet. */
export function selectCharacter(
  packs: readonly SpeedCharacterPack[],
  snapshot: SpeedHudSnapshot | null | undefined,
  pin: string | null | undefined,
  lastVendor: VendorDef | null = null, vendors = VENDORS
): CharacterChoice {
  const key = pin?.trim().toLowerCase();
  const exact = key ? packs.find(p => p.id === key) : null;
  if (exact) return { pack: exact, vendor: vendorForPack(exact, vendors) ?? AGENT_VENDOR, pinned: true };
  const pinned = resolvePinnedVendor(key, vendors);
  const vendor = pinned ?? fastestVendor(snapshot, vendors) ?? vendors.find(v => v.id === lastVendor?.id) ?? vendors.find(v => v.id === "openai") ?? AGENT_VENDOR;
  const pack = packs.find(p => p.id === vendor.packId) ??
    packs.find(p => packMatchesVendor(p, vendor)) ?? null;
  return { pack, vendor, pinned: !!pinned };
}

/** 角色名（清单有本地化名优先，其次厂商显示名）。 */
export function characterDisplayName(
  pack: SpeedCharacterPack | null,
  vendor: VendorDef,
  locale: "zh" | "en"
): string {
  if (pack) {
    const n = pack.name;
    const v = locale === "en" ? n.en ?? n["zh-Hans"] : n["zh-Hans"] ?? n.en;
    if (v && v.trim()) return v.trim();
  }
  return locale === "en" ? vendor.en : vendor.zh;
}

/** 厂商对应可用包（给设置页“固定角色”列表用）：每个厂商最多展示一个本地包。 */
export function vendorPackMap(packs: readonly SpeedCharacterPack[], vendors = VENDORS): Map<string, SpeedCharacterPack> {
  const map = new Map<string, SpeedCharacterPack>();
  for (const p of [...packs].sort((a, b) => a.id.localeCompare(b.id))) {
    const v = vendorForPack(p, vendors);
    if (v && (!map.has(v.id) || v.packId === p.id)) map.set(v.id, p);
  }
  return map;
}

/** 供设置页下拉：pin 值 → 标签键（手选固定列表 = 当前目录 + 任何未映射的本地包）。 */
export function pinOptions(packs: readonly SpeedCharacterPack[], vendors = VENDORS): { value: string; vendor: VendorDef | null; pack: SpeedCharacterPack | null }[] {
  const options: { value: string; vendor: VendorDef | null; pack: SpeedCharacterPack | null }[] = [];
  const mapped = vendorPackMap(packs, vendors);
  for (const v of vendors) {
    options.push({ value: v.id, vendor: v, pack: mapped.get(v.id) ?? null });
  }
  for (const p of packs) {
    if (!vendors.some(v => v.packId === p.id || v.id === p.id)) options.push({ value: p.id, vendor: null, pack: p });
  }
  return options;
}

export { getVendor, AGENT_VENDOR };
