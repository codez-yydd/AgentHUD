/**
 * 本地 Agent Speed 角色包播放器（rig.json + atlas.png，WebGL2）。
 *
 * 防“上半身与脚断开”的硬约束（对应 GPT 多姿势修复）：
 *  1. 同一个 rig 的**全部 part** 每帧只读同一份 `worldMatrices`（由同一份参数向量一次算出）；
 *     顶点着色器按该 rig 自带的骨骼索引/权重做线性混合蒙皮（LBS），腰/裙/腿/鞋共享
 *     同一套 chest→lower→skirt 权重，不会一半按旧矩阵、一半按新矩阵。
 *  2. 每帧在一个 JS 任务里 `clear` 后一次性画完全部 part（单缓冲、无深度、预乘 alpha 混合），
 *     不存在“画完上半身，下一帧再画脚”的中间态。
 *  3. 姿势切换整组原子提交：新 rig 编译 + atlas 解码 + GPU 缓冲上传全部成功后才 `commit`；
 *     commit 时同步替换 `current` 并立刻整帧重绘；失败/过期请求不触碰当前帧。
 *     绝不把 A 姿势的 rig 和 B 姿势的 atlas 混在一起，也不做跨 rig 的逐部件交叉淡入。
 *  4. 不把身体拆成多个 DOM/CSS 图层，不做单独的半身/脚变换。
 */
import { stabilizeLegSeams } from "./legSeams";
import { applyTurn, canTurn } from "./poseSwitch";
import { CharacterMotion, placeWings } from "./motion";
import type { SpeedCharacterPack, CharacterSourceAdapter } from "../types";
import {
  compileRig,
  computeWorld,
  defaultParams,
  partOpacity,
  type CompiledPart,
  type CompiledRig,
} from "./rigModel";

// Extra transparent space for raised arms and moving hair. Expand the displayed
// canvas by the same factor so the neutral pose and card anchors stay put.
const OVERSCAN = 1.14;
const MAX_BONE_SLOTS = 112;
const MAX_GPU_INFLUENCES = 4;

const VERT_SRC = `#version 300 es
precision highp float;
layout(location = 0) in vec2 a_pos;
layout(location = 1) in vec2 a_uv;
layout(location = 2) in vec4 a_bones;
layout(location = 3) in vec4 a_weights;
uniform vec4 u_boneMat[${MAX_BONE_SLOTS}];
uniform vec2 u_boneT[${MAX_BONE_SLOTS}];
uniform vec2 u_canvas;
uniform vec2 u_atlas;
out vec2 v_uv;
void main() {
  vec2 p = vec2(0.0);
  for (int i = 0; i < 4; i++) {
    int bi = int(a_bones[i] + 0.5);
    vec4 m = u_boneMat[bi];
    vec2 t = u_boneT[bi];
    vec2 q = vec2(m.x * a_pos.x + m.y * a_pos.y, m.z * a_pos.x + m.w * a_pos.y) + t;
    p += a_weights[i] * q;
  }
  vec2 ndc = vec2(p.x / u_canvas.x * 2.0 - 1.0, 1.0 - p.y / u_canvas.y * 2.0);
  gl_Position = vec4(ndc / ${OVERSCAN}, 0.0, 1.0);
  v_uv = a_uv / u_atlas;
}`;

const FRAG_SRC = `#version 300 es
precision highp float;
uniform sampler2D u_tex;
uniform float u_opacity;
in vec2 v_uv;
out vec4 outColor;
void main() {
  vec4 c = texture(u_tex, v_uv);
  outColor = vec4(c.rgb * c.a, c.a) * u_opacity;
}`;

interface GpuPart {
  name: string;
  vao: WebGLVertexArrayObject;
  buffers: WebGLBuffer[];
  indexCount: number;
  opacity: CompiledPart["opacity"];
}

interface PoseResources {
  key: string;
  packId: string;
  pose: string;
  rig: CompiledRig;
  texture: WebGLTexture;
  parts: GpuPart[];
  indexCount: number;
  vertexCount: number;
  loadMs: number;
}

export interface RigPlayerStatus {
  phase: "empty" | "loading" | "ready" | "error";
  packId: string | null;
  pose: string | null;
  error: string | null;
  loadMs: number | null;
  webgl2: boolean;
}

export interface RigPlayerOptions {
  motion?: SpeedCharacterPack["motion"];
  canvas: HTMLCanvasElement;
  reducedMotion?: boolean;
  onStatus?: (status: RigPlayerStatus) => void;
  /** 动画冻结时钟（秒）；null = 走真实时钟。截图验证时传固定值。 */
  frozenTimeSec?: number | null;
}

function compileShader(gl: WebGL2RenderingContext, type: number, src: string): WebGLShader {
  const sh = gl.createShader(type);
  if (!sh) throw new Error("createShader 失败");
  gl.shaderSource(sh, src);
  gl.compileShader(sh);
  if (!gl.getShaderParameter(sh, gl.COMPILE_STATUS)) {
    const log = gl.getShaderInfoLog(sh) ?? "unknown";
    gl.deleteShader(sh);
    throw new Error("着色器编译失败: " + log);
  }
  return sh;
}

function linkProgram(gl: WebGL2RenderingContext): WebGLProgram {
  const vs = compileShader(gl, gl.VERTEX_SHADER, VERT_SRC);
  const fs = compileShader(gl, gl.FRAGMENT_SHADER, FRAG_SRC);
  const prog = gl.createProgram();
  if (!prog) throw new Error("createProgram 失败");
  gl.attachShader(prog, vs);
  gl.attachShader(prog, fs);
  gl.linkProgram(prog);
  gl.deleteShader(vs);
  gl.deleteShader(fs);
  if (!gl.getProgramParameter(prog, gl.LINK_STATUS)) {
    const log = gl.getProgramInfoLog(prog) ?? "unknown";
    gl.deleteProgram(prog);
    throw new Error("着色器链接失败: " + log);
  }
  return prog;
}

async function decodeImage(blob: Blob): Promise<ImageBitmap | HTMLImageElement> {
  if (typeof createImageBitmap === "function") {
    try {
      return await createImageBitmap(blob);
    } catch {
      /* 回退到 <img> 解码 */
    }
  }
  const url = URL.createObjectURL(blob);
  try {
    const img = new Image();
    img.decoding = "async";
    await new Promise<void>((resolve, reject) => {
      img.onload = () => resolve();
      img.onerror = () => reject(new Error("atlas 图片解码失败"));
      img.src = url;
    });
    return img;
  } finally {
    // 图片已解码进内存，URL 可释放；ImageBitmap/HTMLImageElement 都能直接上传纹理
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  }
}

export class RigPlayer {
  private canvas: HTMLCanvasElement;
  private gl: WebGL2RenderingContext | null = null;
  private program: WebGLProgram | null = null;
  private adapter: CharacterSourceAdapter | null = null;
  private onStatus?: (status: RigPlayerStatus) => void;
  private reducedMotion: boolean;
  private frozenTimeSec: number | null;

  private uBoneMat: WebGLUniformLocation | null = null;
  private uBoneT: WebGLUniformLocation | null = null;
  private uCanvas: WebGLUniformLocation | null = null;
  private uAtlas: WebGLUniformLocation | null = null;
  private uOpacity: WebGLUniformLocation | null = null;
  private uTex: WebGLUniformLocation | null = null;

  private readonly seated: boolean;
  private turnTime: number | null = null;
  private staged: { pose: PoseResources; resolve: (ok:boolean)=>void } | null = null;
  private fade: { frame: HTMLCanvasElement; animation: Animation } | null = null;
  private turnValues = new Float64Array(0);
  private current: PoseResources | null = null;
  private loadingKey: string | null = null;
  private requestSeq = 0;

  private world = new Float64Array(0);
  private values = new Float64Array(0);
  private boneMat = new Float32Array(MAX_BONE_SLOTS * 4);
  private boneT = new Float32Array(MAX_BONE_SLOTS * 2);

  private raf = 0;
  private running = false;
  private readonly motion: CharacterMotion;
  private lastDrawMs = 0;
  private intensity = 0;
  private disposed = false;
  private contextLost = false;

  constructor(opts: RigPlayerOptions) {
    this.seated = opts.motion?.seated === true;
    this.motion = new CharacterMotion(opts.motion);
    this.canvas = opts.canvas;
    this.onStatus = opts.onStatus;
    this.reducedMotion = !!opts.reducedMotion;
    this.frozenTimeSec = opts.frozenTimeSec ?? null;
    this.gl = this.initGl();
    if (this.gl) {
      this.program = linkProgram(this.gl);
      const gl = this.gl;
      const prog = this.program;
      this.uBoneMat = gl.getUniformLocation(prog, "u_boneMat");
      this.uBoneT = gl.getUniformLocation(prog, "u_boneT");
      this.uCanvas = gl.getUniformLocation(prog, "u_canvas");
      this.uAtlas = gl.getUniformLocation(prog, "u_atlas");
      this.uOpacity = gl.getUniformLocation(prog, "u_opacity");
      this.uTex = gl.getUniformLocation(prog, "u_tex");
      gl.useProgram(prog);
      gl.uniform1i(this.uTex, 0);
      gl.disable(gl.DEPTH_TEST);
      gl.disable(gl.CULL_FACE);
      gl.enable(gl.BLEND);
      gl.blendEquation(gl.FUNC_ADD);
      gl.blendFunc(gl.ONE, gl.ONE_MINUS_SRC_ALPHA);
      gl.clearColor(0, 0, 0, 0);
      this.canvas.addEventListener("webglcontextlost", this.handleContextLost, false);
      this.canvas.addEventListener("webglcontextrestored", this.handleContextRestored, false);
    }
  }

  private initGl(): WebGL2RenderingContext | null {
    try {
      return this.canvas.getContext("webgl2", {
        alpha: true,
        premultipliedAlpha: true,
        antialias: true,
        depth: false,
        stencil: false,
        preserveDrawingBuffer: true,
        powerPreference: "default",
      });
    } catch {
      return null;
    }
  }

  private handleContextLost = (e: Event) => {
    e.preventDefault();
    this.contextLost = true;
    this.emitStatus({ phase: "error", packId: this.current?.packId ?? null, pose: this.current?.pose ?? null, error: "WebGL 上下文丢失", loadMs: null, webgl2: true });
  };

  private handleContextRestored = () => {
    // 上下文恢复后交由上层重新 setPose（旧 GPU 资源已随上下文失效）
    this.contextLost = false;
  };

  get webgl2Available(): boolean {
    return !!this.gl && !this.contextLost;
  }

  setAdapter(adapter: CharacterSourceAdapter): void {
    this.adapter = adapter;
  }

  setReducedMotion(v: boolean): void {
    this.reducedMotion = v;
    if (v) this.finishTransition();
  }

  setIntensity(v: number): void {
    this.intensity = Number.isFinite(v) ? Math.min(1, Math.max(0, v)) : 0;
  }

  /** 冻结动画时钟（秒）；传 null 恢复真实时钟。 */
  setFrozenTime(sec: number | null): void {
    this.frozenTimeSec = sec;
    if (sec !== null) this.finishTransition();
    if (this.current) this.drawFrame(performance.now(), true);
  }

  /** 当前已提交的姿势信息（调试/验证用）。 */
  getState(): { transition: "turn" | "fade" | null; turnTime: number | null; packId: string; pose: string; rigName: string; parts: number; vertices: number; bones: number; loadMs: number } | null {
    const c = this.current;
    if (!c) return null;
    return {
      transition: this.fade ? "fade" : this.turnTime !== null ? "turn" : null,
      turnTime: this.turnTime,
      packId: c.packId,
      pose: c.pose,
      rigName: c.rig.name,
      parts: c.parts.length,
      vertices: c.vertexCount,
      bones: c.rig.boneCount,
      loadMs: c.loadMs,
    };
  }

  get loading(): string | null {
    return this.loadingKey;
  }



  private emitStatus(status: RigPlayerStatus): void {
    this.onStatus?.(status);
  }

  /**
   * 请求切换到 pack/pose。返回 Promise<boolean>：true = 已成为当前帧；false = 被更新的
   * 请求取代/失败（失败时保留旧帧，不破坏当前画面）。整组 rig+atlas 就绪后才原子提交。
   */
  async setPose(packId: string, pose: string): Promise<boolean> {
    const adapter = this.adapter;
    if (this.disposed || !adapter) return false;
    const key = `${packId}/${pose}`;
    if (!this.gl || this.contextLost) {
      this.emitStatus({ phase: "error", packId, pose, error: "WebGL2 不可用", loadMs: null, webgl2: false });
      return false;
    }
    if (this.current?.key === key && !this.loadingKey) return true;
    // 同一目标正在加载：直接返回，必须在 ++requestSeq 之前判断——否则这次调用会把
    // 正在进行的加载作废，而自己又没有发起新的加载，最终没有任何一帧提交。
    if (this.loadingKey === key) return false;
    const seq = ++this.requestSeq;
    if (this.staged) {
      this.destroyPose(this.staged.pose);
      this.staged.resolve(false);
      this.staged = null;
    }
    if (this.current?.key === key) {
      this.loadingKey = null;
      this.emitStatus({ phase:"ready", packId, pose, error:null, loadMs:this.current.loadMs, webgl2:true });
      return true;
    }
    this.loadingKey = key;
    this.emitStatus({ phase: "loading", packId, pose, error: null, loadMs: null, webgl2: true });
    const started = performance.now();
    let built: PoseResources | null = null;
    try {
      const [rigRaw, atlasBuf] = await Promise.all([
        adapter.loadRig(packId, pose),
        adapter.loadAtlas(packId, pose),
      ]);
      if (this.disposed || seq !== this.requestSeq) return false;
      const rig = compileRig(rigRaw);
      stabilizeLegSeams(rig);
      if (rig.boneCount > MAX_BONE_SLOTS) {
        throw new Error(`rig 骨骼数 ${rig.boneCount} 超出播放器上限 ${MAX_BONE_SLOTS}`);
      }
      if (rig.maxInfluences > MAX_GPU_INFLUENCES) {
        throw new Error(`rig 每顶点影响骨骼数 ${rig.maxInfluences} 超出 ${MAX_GPU_INFLUENCES}`);
      }
      const image = await decodeImage(new Blob([atlasBuf], { type: "image/png" }));
      if (this.disposed || seq !== this.requestSeq) {
        if (typeof ImageBitmap !== "undefined" && image instanceof ImageBitmap) image.close();
        return false;
      }
      built = this.uploadPose(key, packId, pose, rig, image, performance.now() - started);
      if (typeof ImageBitmap !== "undefined" && image instanceof ImageBitmap) image.close();
      if (this.disposed || seq !== this.requestSeq) {
        this.destroyPose(built);
        return false;
      }
      if (this.current && this.running && !this.reducedMotion && this.frozenTimeSec === null && !document.hidden) {
        const next = built;
        return new Promise<boolean>(resolve => {
          this.staged = { pose: next, resolve };
          if (this.turnTime === null && !this.fade) this.beginTransition();
        });
      }
      this.commitPose(built);
      this.drawFrame(performance.now(), true);
      return true;
    } catch (e) {
      if (built) this.destroyPose(built);
      if (seq === this.requestSeq) {
        this.loadingKey = null;
        this.emitStatus({
          phase: "error",
          packId,
          pose,
          error: e instanceof Error ? e.message : String(e),
          loadMs: null,
          webgl2: !!this.gl,
        });
      }
      return false;
    }
  }

  private commitPose(next: PoseResources) {
    const old = this.current;
    this.current = next;
    this.loadingKey = null;
    this.resizeCanvasForRig(next.rig);
    placeWings(this.canvas,next.rig);
    if (old) this.destroyPose(old);
    this.emitStatus({ phase:"ready", packId:next.packId, pose:next.pose, error:null, loadMs:next.loadMs, webgl2:true });
  }

  private commitStaged() {
    const next = this.staged;
    if (!next) return;
    this.staged = null;
    this.commitPose(next.pose);
    next.resolve(true);
  }

  private beginTransition() {
    if (!this.staged || !this.current) return;
    const next = this.staged.pose;
    if (!this.seated && next.pose !== "sleepy" && next.pose !== "wait" &&
        canTurn(this.current.rig) && canTurn(next.rig)) {
      this.turnTime = 0;
      return;
    }
    // Only retain a composited frame, never a second animated body or atlas.
    const frame = document.createElement("canvas");
    frame.width = this.canvas.width;
    frame.height = this.canvas.height;
    const ctx = frame.getContext("2d");
    if (ctx && this.canvas.parentElement) {
      ctx.drawImage(this.canvas,0,0);
      frame.className = "char-stage__outgoing";
      frame.style.transform = this.canvas.style.transform;
      frame.setAttribute("aria-hidden","true");
      this.canvas.after(frame);
      const timing = { duration: next.pose === "sleepy" ? 420 : 300, easing:"ease-in-out" };
      const animation = this.canvas.animate([{opacity:0},{opacity:1}],timing);
      frame.animate([{opacity:1},{opacity:0}],timing);
      this.fade = { frame, animation };
      animation.onfinish = () => {
        frame.remove();
        if (this.fade?.frame === frame) this.fade = null;
      };
    }
    this.commitStaged();
    this.drawFrame(performance.now(),true);
  }

  private finishTransition() {
    this.fade?.animation.cancel();
    this.fade?.frame.remove();
    this.fade = null;
    this.turnTime = null;
    this.commitStaged();
  }

  private resizeCanvasForRig(rig: CompiledRig): void {
    this.canvas.style.transform = "scale(" + OVERSCAN + ")";
    const dpr = Math.min(1, Math.max(.5, 484 * OVERSCAN * (window.devicePixelRatio || 1) * 1.6 / Math.max(rig.canvasW, rig.canvasH)));
    // 设计画布比例决定内部像素尺寸；外层 CSS 决定显示大小
    const targetW = Math.max(1, Math.round(rig.canvasW * dpr));
    const targetH = Math.max(1, Math.round(rig.canvasH * dpr));
    if (this.canvas.width !== targetW || this.canvas.height !== targetH) {
      this.canvas.width = targetW;
      this.canvas.height = targetH;
    }
  }

  private uploadPose(
    key: string,
    packId: string,
    pose: string,
    rig: CompiledRig,
    image: ImageBitmap | HTMLImageElement,
    loadMs: number
  ): PoseResources {
    const gl = this.gl!;
    const prog = this.program!;
    const texture = gl.createTexture();
    if (!texture) throw new Error("createTexture 失败");
    gl.bindTexture(gl.TEXTURE_2D, texture);
    gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, false);
    gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, false);
    gl.pixelStorei(gl.UNPACK_ALIGNMENT, 1);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, image);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR_MIPMAP_LINEAR);
    gl.generateMipmap(gl.TEXTURE_2D);
    const aniso = gl.getExtension("EXT_texture_filter_anisotropic");
    if (aniso) {
      const max = gl.getParameter(aniso.MAX_TEXTURE_MAX_ANISOTROPY_EXT) as number;
      gl.texParameterf(gl.TEXTURE_2D, aniso.TEXTURE_MAX_ANISOTROPY_EXT, Math.min(8, max));
    }
    gl.bindTexture(gl.TEXTURE_2D, null);

    const parts: GpuPart[] = [];
    let indexCount = 0;
    let vertexCount = 0;
    try {
      for (const part of rig.parts) {
        vertexCount += part.vertexCount;
        indexCount += part.triangles.length;
        const vao = gl.createVertexArray();
        if (!vao) throw new Error("createVertexArray 失败");
        gl.bindVertexArray(vao);
        const buffers: WebGLBuffer[] = [];
        const makeBuf = (data: ArrayBufferView, target: number, usage: number): WebGLBuffer => {
          const buf = gl.createBuffer();
          if (!buf) throw new Error("createBuffer 失败");
          gl.bindBuffer(target, buf);
          gl.bufferData(target, data, usage);
          buffers.push(buf);
          return buf;
        };
        const n = part.vertexCount;
        // 位置（静止坐标）
        // 关键：rigModel 里 vertices 是 Float64Array（CPU 参考蒙皮用双精度）。WebGL2 的
        // vertexAttribPointer(type=FLOAT) 固定按 32-bit float 取数；若直接传 Float64Array，
        // 字节错位会导致整帧不可见。这里显式转成 Float32Array 再上传。
        const positions = part.vertices instanceof Float32Array
          ? part.vertices
          : Float32Array.from(part.vertices);
        makeBuf(positions, gl.ARRAY_BUFFER, gl.STATIC_DRAW);
        gl.enableVertexAttribArray(0);
        gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 0, 0);
        // UV（Float32Array；类型不符时同样显式转）
        const uvs = part.uv instanceof Float32Array ? part.uv : Float32Array.from(part.uv);
        makeBuf(uvs, gl.ARRAY_BUFFER, gl.STATIC_DRAW);
        gl.enableVertexAttribArray(1);
        gl.vertexAttribPointer(1, 2, gl.FLOAT, false, 0, 0);
        // 骨骼索引（扩成 vec4，未用位填 0、权重 0）与权重
        const bones4 = new Float32Array(n * 4);
        const weights4 = new Float32Array(n * 4);
        const k = part.influences;
        for (let v = 0; v < n; v++) {
          for (let j = 0; j < k && j < 4; j++) {
            bones4[v * 4 + j] = part.bones[v * k + j];
            weights4[v * 4 + j] = part.weights[v * k + j];
          }
        }
        makeBuf(bones4, gl.ARRAY_BUFFER, gl.STATIC_DRAW);
        gl.enableVertexAttribArray(2);
        gl.vertexAttribPointer(2, 4, gl.FLOAT, false, 0, 0);
        makeBuf(weights4, gl.ARRAY_BUFFER, gl.STATIC_DRAW);
        gl.enableVertexAttribArray(3);
        gl.vertexAttribPointer(3, 4, gl.FLOAT, false, 0, 0);
        // 索引（Uint32Array + drawElements UNSIGNED_INT；类型不符时同样显式转）
        const indices = part.triangles instanceof Uint32Array ? part.triangles : Uint32Array.from(part.triangles);
        makeBuf(indices, gl.ELEMENT_ARRAY_BUFFER, gl.STATIC_DRAW);
        gl.bindVertexArray(null);
        gl.bindBuffer(gl.ARRAY_BUFFER, null);
        parts.push({ name: part.name, vao, buffers, indexCount: part.triangles.length, opacity: part.opacity });
      }
      gl.useProgram(prog);
    } catch (e) {
      // 回滚半成品 GPU 资源
      for (const p of parts) {
        try {
          gl.deleteVertexArray(p.vao);
          for (const b of p.buffers) gl.deleteBuffer(b);
        } catch {
          /* ignore */
        }
      }
      gl.deleteTexture(texture);
      throw e;
    }
    return { key, packId, pose, rig, texture, parts, indexCount, vertexCount, loadMs };
  }

  private destroyPose(res: PoseResources): void {
    const gl = this.gl;
    if (!gl) return;
    try {
      for (const p of res.parts) {
        gl.deleteVertexArray(p.vao);
        for (const b of p.buffers) gl.deleteBuffer(b);
      }
      gl.deleteTexture(res.texture);
    } catch {
      /* 上下文可能已丢失，忽略清理错误 */
    }
    res.parts.length = 0;
  }

  /**
   * 绘制一整帧：同一份 `values` → 同一份 `world` 矩阵 → 同一组 uniforms → 清屏后
   * 连续画完所有 part。绝不在此函数中途 await / 读外部会变的姿势状态。
   */
  private drawFrame(timeMs: number, force = false): void {
    const gl = this.gl;
    const prog = this.program;
    if (!gl || !this.current || !prog || this.contextLost || this.disposed) return;
    if (!force) {
      // 空闲约 30fps，活动约 60fps，省 CPU/GPU；姿势切换与冻结时钟走 force
      if (timeMs - this.lastDrawMs < (this.reducedMotion ? 500 : this.turnTime === null && this.intensity < .01 ? 32 : 15)) return;
    }
    const dt = (timeMs - this.lastDrawMs) / 1000;
    this.lastDrawMs = timeMs;
    if (this.turnTime !== null) {
      const before = this.turnTime;
      this.turnTime += Math.min(.05,Math.max(0,dt));
      if (before < .2 && this.turnTime >= .2) {
        this.turnTime = .2;
        this.commitStaged();
      }
      if (this.turnTime >= .7) this.turnTime = null;
    }
    const res = this.current;
    const rig = res.rig;
    if (this.values.length !== rig.params.length) this.values = defaultParams(rig);
    this.motion.update(rig, this.values, res.pose, this.intensity, dt, this.reducedMotion, this.frozenTimeSec);
    if (this.world.length !== rig.bones.length * 6) this.world = new Float64Array(rig.bones.length * 6);
    let values = this.values;
    if (this.turnTime !== null) {
      if (this.turnValues.length !== values.length) this.turnValues = new Float64Array(values.length);
      this.turnValues.set(values);
      values = this.turnValues;
      applyTurn(rig,values,this.turnTime);
    }
    computeWorld(rig, values, this.world);

    // 把所有骨骼矩阵装进 uniforms（所有 part 共享）
    this.boneMat.fill(0);
    this.boneT.fill(0);
    for (let b = 0; b < rig.bones.length; b++) {
      const o = b * 6;
      this.boneMat[b * 4] = this.world[o];
      this.boneMat[b * 4 + 1] = this.world[o + 1];
      this.boneMat[b * 4 + 2] = this.world[o + 2];
      this.boneMat[b * 4 + 3] = this.world[o + 3];
      this.boneT[b * 2] = this.world[o + 4];
      this.boneT[b * 2 + 1] = this.world[o + 5];
    }

    gl.viewport(0, 0, this.canvas.width, this.canvas.height);
    gl.clearColor(0, 0, 0, 0);
    gl.clear(gl.COLOR_BUFFER_BIT);
    gl.useProgram(prog);
    gl.uniform4fv(this.uBoneMat, this.boneMat);
    gl.uniform2fv(this.uBoneT, this.boneT);
    gl.uniform2f(this.uCanvas, rig.canvasW, rig.canvasH);
    gl.uniform2f(this.uAtlas, rig.atlasW, rig.atlasH);
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, res.texture);
    gl.uniform1i(this.uTex, 0);
    for (const part of res.parts) {
      const opacity = partOpacity(part, values);
      if (opacity < 0.002) continue;
      gl.uniform1f(this.uOpacity, opacity);
      gl.bindVertexArray(part.vao);
      gl.drawElements(gl.TRIANGLES, part.indexCount, gl.UNSIGNED_INT, 0);
    }
    gl.bindVertexArray(null);
    gl.bindTexture(gl.TEXTURE_2D, null);
  }

  /** 启动渲染循环（窗口可见时才调用；隐藏时由上层 stop）。 */
  start(): void {
    if (this.running || this.disposed) return;
    this.running = true;
    this.lastDrawMs = performance.now();
    const tick = () => {
      if (!this.running || this.disposed) return;
      this.raf = requestAnimationFrame(tick);
      if (document.hidden) return;
      if (this.staged && this.turnTime === null && !this.fade) this.beginTransition();
      if (this.frozenTimeSec != null) return; // 冻结时钟不自动重绘（setPose/setFrozenTime 触发）
      this.drawFrame(performance.now());
    };
    this.raf = requestAnimationFrame(tick);
  }

  stop(): void {
    this.running = false;
    if (this.raf) cancelAnimationFrame(this.raf);
    this.raf = 0;
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.stop();
    if (this.staged) {
      this.destroyPose(this.staged.pose);
      this.staged.resolve(false);
      this.staged = null;
    }
    this.finishTransition();
    this.requestSeq++;
    const gl = this.gl;
    if (this.current) this.destroyPose(this.current);
    this.current = null;
    if (progSafe(this.program)) {
      try {
        gl?.deleteProgram(this.program!);
      } catch {
        /* ignore */
      }
    }
    this.program = null;
    this.canvas.removeEventListener("webglcontextlost", this.handleContextLost, false);
    this.canvas.removeEventListener("webglcontextrestored", this.handleContextRestored, false);
  }
}

function progSafe(p: WebGLProgram | null): boolean {
  return !!p;
}
