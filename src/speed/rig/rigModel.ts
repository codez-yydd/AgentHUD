/**
 * Agent Speed 角色包 rig.json 的纯逻辑实现（格式 `agent-speed-character` v1）。
 *
 * 与上游 `spec/CHARACTERS.md` 第 3 节 / `characters/reference/rig.py` 同口径：
 *   1. 参数按 ranges 夹紧，缺省取 default；
 *   2. 每根骨骼按 parents-first 顺序累加各通道驱动（keys 分段线性、区间外取端点），
 *      局部仿射 = T(x,y) · T(pivot) · R(rotate) · S(1+scaleX, 1+scaleY) · T(-pivot)，
 *      旋转角度制、屏幕上 y 向下为正（顺时针）。骨骼世界矩阵 = 父世界矩阵 · 局部矩阵；
 *   3. 每个顶点 = Σ 权重 · 骨骼世界矩阵 · 静止坐标（线性混合蒙皮 LBS）。
 *
 * 关键防断裂约定（GPT 等角色“上半身和脚断开”的根因防线）：
 *   - 一帧之内 **所有 part 共用同一份 `world` 矩阵数组**，由同一份 rig 的同一份参数向量
 *     一次算出；绝不按 part 分别计时/分别变换/分别缓存骨骼状态。
 *   - 姿势切换（rig + atlas）整组原子替换：加载完成前旧帧不变，替换后的第一帧完整清屏
 *     并用新 rig 的全部部件重绘；不对两个不同 rig 的部件做交叉淡入或局部混合。
 *   - 脚/裙/腰的混合权重全部来自同一个 rig 的权重表，不再额外叠加任何 CSS/层级位移。
 */

export const CH_ROTATE = 0;
export const CH_X = 1;
export const CH_Y = 2;
export const CH_SCALEX = 3;
export const CH_SCALEY = 4;

export interface RigParam {
  id: string;
  min: number;
  max: number;
  def: number;
}

export interface BoneDriver {
  param: number;
  channel: number;
  xs: Float64Array;
  ys: Float64Array;
}

export interface RigBone {
  name: string;
  parent: number;
  pivotX: number;
  pivotY: number;
  drivers: BoneDriver[];
}

export interface OpacityDriver {
  param: number;
  xs: Float64Array;
  ys: Float64Array;
}

export interface CompiledPart {
  name: string;
  tag: string;
  order: number;
  vertexCount: number;
  /** 静止坐标（canvas px），长度 2N。 */
  vertices: Float64Array;
  /** atlas 像素坐标，长度 2N。 */
  uv: Float32Array;
  triangles: Uint32Array;
  influences: number;
  /** 每顶点 influences 个骨骼索引（扁平，长度 N*influences）。 */
  bones: Uint16Array;
  /** 每顶点 influences 个权重（扁平）。 */
  weights: Float32Array;
  opacity: OpacityDriver[];
}

export interface CompiledRig {
  name: string;
  canvasW: number;
  canvasH: number;
  atlasW: number;
  atlasH: number;
  atlasFile: string;
  params: RigParam[];
  paramIndex: Map<string, number>;
  bones: RigBone[];
  parts: CompiledPart[];
  maxInfluences: number;
  boneCount: number;
  /** 调试/校验用：landmarks 原样保留（面框、脚、腰等）；不参与渲染数学。 */
  landmarks: Record<string, unknown>;
  physics: unknown;
}

function num(v: unknown, fallback = 0): number {
  return typeof v === "number" && Number.isFinite(v) ? v : fallback;
}

function channelOf(raw: unknown): number {
  switch (raw) {
    case "rotate": return CH_ROTATE;
    case "x": return CH_X;
    case "y": return CH_Y;
    case "scaleX": return CH_SCALEX;
    case "scaleY": return CH_SCALEY;
    default: return -1;
  }
}

function sortedKeys(keys: unknown, what: string): { xs: Float64Array; ys: Float64Array } {
  if (!Array.isArray(keys) || keys.length === 0) throw new Error(`${what}: keys 为空`);
  const pairs: [number, number][] = [];
  for (const k of keys) {
    if (!Array.isArray(k) || k.length < 2) throw new Error(`${what}: key 形状非法`);
    const x = Number(k[0]);
    const y = Number(k[1]);
    if (!Number.isFinite(x) || !Number.isFinite(y)) throw new Error(`${what}: key 非数值`);
    pairs.push([x, y]);
  }
  pairs.sort((a, b) => a[0] - b[0]);
  const xs = new Float64Array(pairs.length);
  const ys = new Float64Array(pairs.length);
  for (let i = 0; i < pairs.length; i++) {
    xs[i] = pairs[i][0];
    ys[i] = pairs[i][1];
  }
  return { xs, ys };
}

/** 分段线性采样；区间外取端点（flat outside keys）。xs 升序。 */
export function sampleKeys(xs: Float64Array, ys: Float64Array, x: number): number {
  const n = xs.length;
  if (n === 0) return 0;
  if (x <= xs[0]) return ys[0];
  if (x >= xs[n - 1]) return ys[n - 1];
  // 小数组线性扫描（通常 2~5 个 key）比二分更快且无分支错误
  for (let i = 1; i < n; i++) {
    if (x <= xs[i]) {
      const x0 = xs[i - 1];
      const x1 = xs[i];
      if (x1 === x0) return ys[i];
      const t = (x - x0) / (x1 - x0);
      return ys[i - 1] + (ys[i] - ys[i - 1]) * t;
    }
  }
  return ys[n - 1];
}

/** 把 rig.json 原始 JSON 编译为带类型数组的结构；非法输入抛出带原因的错误。 */
export function compileRig(raw: unknown): CompiledRig {
  if (!raw || typeof raw !== "object") throw new Error("rig.json 不是对象");
  const doc = raw as Record<string, unknown>;
  if (doc.format !== "agent-speed-character" || doc.version !== 1) {
    throw new Error(`不支持的 rig 格式: ${String(doc.format)} v${String(doc.version)}`);
  }
  const canvas = doc.canvas as unknown;
  const atlas = doc.atlas as Record<string, unknown> | undefined;
  if (!Array.isArray(canvas) || canvas.length < 2) throw new Error("rig.canvas 非法");
  if (!atlas || !Array.isArray(atlas.size) || atlas.size.length < 2) throw new Error("rig.atlas 非法");
  const canvasW = num(canvas[0]);
  const canvasH = num(canvas[1]);
  const atlasW = num(atlas.size[0]);
  const atlasH = num(atlas.size[1]);
  if (!(canvasW > 0 && canvasH > 0 && atlasW > 0 && atlasH > 0)) throw new Error("rig 画布/atlas 尺寸非法");

  const params: RigParam[] = [];
  const paramIndex = new Map<string, number>();
  const rawParams = Array.isArray(doc.params) ? doc.params : [];
  for (const p of rawParams as Record<string, unknown>[]) {
    const id = String(p.id ?? "");
    if (!id || paramIndex.has(id)) continue;
    paramIndex.set(id, params.length);
    params.push({
      id,
      min: num(p.min, -1),
      max: num(p.max, 1),
      def: num(p.default, 0),
    });
  }

  // 骨骼（parents-first）。parent 必须在当前骨骼之前出现。
  const rawBones = Array.isArray(doc.bones) ? (doc.bones as Record<string, unknown>[]) : [];
  const boneIndex = new Map<string, number>();
  const bones: RigBone[] = [];
  for (let i = 0; i < rawBones.length; i++) {
    const b = rawBones[i];
    const name = String(b.name ?? "");
    const pivot = b.pivot as unknown;
    if (!name || boneIndex.has(name) || !Array.isArray(pivot) || pivot.length < 2) {
      throw new Error(`rig 骨骼非法: ${name || "#" + i}`);
    }
    let parent = -1;
    if (b.parent !== null && b.parent !== undefined) {
      const p = boneIndex.get(String(b.parent));
      if (p === undefined) throw new Error(`rig 骨骼 ${name} 的父骨骼不在前面`);
      parent = p;
    }
    boneIndex.set(name, i);
    bones.push({
      name,
      parent,
      pivotX: num(pivot[0]),
      pivotY: num(pivot[1]),
      drivers: [],
    });
  }
  if (bones.length === 0) throw new Error("rig 没有骨骼");

  const rawDrivers = Array.isArray(doc.drivers) ? (doc.drivers as Record<string, unknown>[]) : [];
  for (const d of rawDrivers) {
    const bi = boneIndex.get(String(d.bone));
    const pi = paramIndex.get(String(d.param));
    const ch = channelOf(d.channel);
    if (bi === undefined || pi === undefined || ch < 0) continue;
    const { xs, ys } = sortedKeys(d.keys, `driver ${String(d.param)}→${String(d.bone)}.${String(d.channel)}`);
    bones[bi].drivers.push({ param: pi, channel: ch, xs, ys });
  }

  // part 透明度驱动
  const opacityByName = new Map<string, OpacityDriver[]>();
  const rawPartDrivers = Array.isArray(doc.partDrivers) ? (doc.partDrivers as Record<string, unknown>[]) : [];
  for (const d of rawPartDrivers) {
    const pi = paramIndex.get(String(d.param));
    const partName = String(d.part ?? "");
    if (pi === undefined || !partName || !Array.isArray(d.keys)) continue;
    const pairs: [number, number][] = [];
    for (const k of d.keys as unknown[]) {
      if (!Array.isArray(k)) continue;
      const x = Number(k[0]);
      const y = k.length > 1 ? Number(k[1]) : 0;
      if (Number.isFinite(x) && Number.isFinite(y)) pairs.push([x, y]);
    }
    if (!pairs.length) continue;
    pairs.sort((a, b) => a[0] - b[0]);
    const xs = new Float64Array(pairs.map((p) => p[0]));
    const ys = new Float64Array(pairs.map((p) => p[1]));
    const list = opacityByName.get(partName) ?? [];
    list.push({ param: pi, xs, ys });
    opacityByName.set(partName, list);
  }

  // parts：按 order 升序（相同 order 保持原文件顺序）
  const rawParts = Array.isArray(doc.parts) ? (doc.parts as Record<string, unknown>[]) : [];
  const indexed = rawParts.map((p, i) => ({ p, i }));
  indexed.sort((a, b) => num(a.p.order) - num(b.p.order) || a.i - b.i);
  const parts: CompiledPart[] = [];
  let maxInfluences = 0;
  for (const { p } of indexed) {
    const name = String(p.name ?? "");
    const verticesRaw = p.vertices as unknown;
    const uvRaw = p.uv as unknown;
    const triRaw = p.triangles as unknown;
    const bonesRaw = p.bones as unknown;
    const weightsRaw = p.weights as unknown;
    const influences = num(p.influences);
    if (!name || !Array.isArray(verticesRaw) || !Array.isArray(uvRaw) || !Array.isArray(triRaw) || !Array.isArray(bonesRaw) || !Array.isArray(weightsRaw)) {
      throw new Error(`rig part 非法: ${name}`);
    }
    const n = Math.floor(verticesRaw.length / 2);
    if (verticesRaw.length % 2 !== 0 || uvRaw.length !== verticesRaw.length || triRaw.length % 3 !== 0) {
      throw new Error(`rig part ${name} 顶点/UV/三角形长度不一致`);
    }
    if (!(influences >= 1) || influences > 8) throw new Error(`rig part ${name} influences 非法`);
    if (bonesRaw.length !== n * influences || weightsRaw.length !== n * influences) {
      throw new Error(`rig part ${name} 骨骼权重数量与顶点不一致`);
    }
    const vertices = new Float64Array(verticesRaw.length);
    for (let i = 0; i < verticesRaw.length; i++) vertices[i] = Number(verticesRaw[i]);
    const uv = new Float32Array(uvRaw.length);
    for (let i = 0; i < uvRaw.length; i++) uv[i] = Number(uvRaw[i]);
    const triangles = new Uint32Array(triRaw.length);
    for (let i = 0; i < triRaw.length; i++) {
      const t = Number(triRaw[i]);
      if (t < 0 || t >= n) throw new Error(`rig part ${name} 三角形索引越界`);
      triangles[i] = t;
    }
    const bonesArr = new Uint16Array(n * influences);
    for (let i = 0; i < n * influences; i++) {
      const b = Number(bonesRaw[i]);
      if (!Number.isInteger(b) || b < 0 || b >= bones.length) throw new Error(`rig part ${name} 骨骼索引越界`);
      bonesArr[i] = b;
    }
    const weights = new Float32Array(n * influences);
    for (let i = 0; i < n * influences; i++) weights[i] = Number(weightsRaw[i]);
    maxInfluences = Math.max(maxInfluences, influences);
    parts.push({
      name,
      tag: String(p.tag ?? ""),
      order: num(p.order),
      vertexCount: n,
      vertices,
      uv,
      triangles,
      influences,
      bones: bonesArr,
      weights,
      opacity: opacityByName.get(name) ?? [],
    });
  }
  if (parts.length === 0) throw new Error("rig 没有 parts");

  return {
    name: String(doc.name ?? ""),
    canvasW,
    canvasH,
    atlasW,
    atlasH,
    atlasFile: String(atlas.file ?? "atlas.png"),
    params,
    paramIndex,
    bones,
    parts,
    maxInfluences,
    boneCount: bones.length,
    physics: doc.physics,
    landmarks: (doc.landmarks as Record<string, unknown>) ?? {},
  };
}

/** 默认参数向量（所有参数取 default 并夹紧）。 */
export function defaultParams(rig: CompiledRig): Float64Array {
  const v = new Float64Array(rig.params.length);
  for (let i = 0; i < rig.params.length; i++) {
    const p = rig.params[i];
    v[i] = Math.min(p.max, Math.max(p.min, p.def));
  }
  return v;
}

/** 写入一个参数（按 ranges 夹紧）；不存在则忽略。返回是否命中。 */
export function setParam(rig: CompiledRig, values: Float64Array, id: string, value: number): boolean {
  const i = rig.paramIndex.get(id);
  if (i === undefined) return false;
  const p = rig.params[i];
  values[i] = Math.min(p.max, Math.max(p.min, value));
  return true;
}

/** 参数向量夹紧（defensive：外部传入的覆盖值可能越界）。 */
export function clampParams(rig: CompiledRig, values: Float64Array): void {
  for (let i = 0; i < rig.params.length; i++) {
    const p = rig.params[i];
    const x = values[i];
    values[i] = Number.isFinite(x) ? Math.min(p.max, Math.max(p.min, x)) : p.def;
  }
}

/**
 * 由参数向量一次算出全部骨骼的世界矩阵（输出布局：每骨骼 6 个浮点
 * `[a, b, c, d, tx, ty]`，x' = a·x + b·y + tx，y' = c·x + d·y + ty）。
 * 所有 part 必须共用这同一份输出。
 */
export function computeWorld(
  rig: CompiledRig,
  values: Float64Array,
  out?: Float64Array
): Float64Array {
  const n = rig.bones.length;
  const world = out && out.length === n * 6 ? out : new Float64Array(n * 6);
  clampParams(rig, values);
  for (let i = 0; i < n; i++) {
    const bone = rig.bones[i];
    let rotate = 0;
    let dx = 0;
    let dy = 0;
    let sx = 0;
    let sy = 0;
    for (let d = 0; d < bone.drivers.length; d++) {
      const drv = bone.drivers[d];
      const v = sampleKeys(drv.xs, drv.ys, values[drv.param]);
      switch (drv.channel) {
        case CH_ROTATE: rotate += v; break;
        case CH_X: dx += v; break;
        case CH_Y: dy += v; break;
        case CH_SCALEX: sx += v; break;
        case CH_SCALEY: sy += v; break;
        default: break;
      }
    }
    const px = bone.pivotX;
    const py = bone.pivotY;
    const r = (rotate * Math.PI) / 180;
    const c = Math.cos(r);
    const s = Math.sin(r);
    const mxx = 1 + sx;
    const myy = 1 + sy;
    const a = c * mxx;
    const b = -s * myy;
    const cc = s * mxx;
    const dd = c * myy;
    const ltx = px - (a * px + b * py) + dx;
    const lty = py - (cc * px + dd * py) + dy;
    const o = i * 6;
    if (bone.parent < 0) {
      world[o] = a;
      world[o + 1] = b;
      world[o + 2] = cc;
      world[o + 3] = dd;
      world[o + 4] = ltx;
      world[o + 5] = lty;
    } else {
      const p = bone.parent * 6;
      const pa = world[p];
      const pb = world[p + 1];
      const pc = world[p + 2];
      const pd = world[p + 3];
      const ptx = world[p + 4];
      const pty = world[p + 5];
      world[o] = pa * a + pb * cc;
      world[o + 1] = pa * b + pb * dd;
      world[o + 2] = pc * a + pd * cc;
      world[o + 3] = pc * b + pd * dd;
      world[o + 4] = pa * ltx + pb * lty + ptx;
      world[o + 5] = pc * ltx + pd * lty + pty;
    }
  }
  return world;
}

/** part 在当前参数下的不透明度（各 partDriver 采样值之积；无驱动恒为 1）。 */
export function partOpacity(part: { opacity: OpacityDriver[] }, values: Float64Array): number {
  let o = 1;
  for (let i = 0; i < part.opacity.length; i++) {
    const d = part.opacity[i];
    o *= sampleKeys(d.xs, d.ys, values[d.param]);
  }
  return o;
}

/**
 * CPU 线性混合蒙皮（测试 / WebGL 不可用时的参考路径）：
 * 返回该 part 变形后的顶点（x,y 平面数组）。与 GPU 顶点着色器同一公式。
 */
export function skinPart(
  part: CompiledPart,
  world: Float64Array,
  out?: Float32Array
): Float32Array {
  const n = part.vertexCount;
  const k = part.influences;
  const res = out && out.length === n * 2 ? out : new Float32Array(n * 2);
  for (let v = 0; v < n; v++) {
    const x = part.vertices[v * 2];
    const y = part.vertices[v * 2 + 1];
    let sx = 0;
    let sy = 0;
    for (let j = 0; j < k; j++) {
      const w = part.weights[v * k + j];
      if (w === 0) continue;
      const o = part.bones[v * k + j] * 6;
      sx += w * (world[o] * x + world[o + 1] * y + world[o + 4]);
      sy += w * (world[o + 2] * x + world[o + 3] * y + world[o + 5]);
    }
    res[v * 2] = sx;
    res[v * 2 + 1] = sy;
  }
  return res;
}
