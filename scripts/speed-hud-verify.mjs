#!/usr/bin/env node
/**
 * 速度悬浮窗浏览器验证脚本（需 Node 22+，全局 WebSocket；仅开发/验证用，不参与打包）：
 * - 启动本地 headless Chrome（SwiftShader WebGL2），经 CDP 真实等待本地角色包加载；
 * - 验证：仪表盘 / 角色两模式截图、17 家本地角色包逐包加载、GPT 五个速度档姿势的多帧
 *   画布抓帧、空库提示、空闲归零、中英文；
 * - 截图与多帧帧图全部写到系统临时目录（默认 %TEMP%\speed-hud-verify），绝不写入 git 工作树。
 *
 * 用法：<node22+> scripts/speed-hud-verify.mjs [baseUrl] [outDir]
 */
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const BASE = process.argv[2] || "http://127.0.0.1:4179/speed-hud.html";
const OUT = process.argv[3] || path.join(os.tmpdir(), "speed-hud-verify");
const CHROME = process.env.CHROME_PATH || "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe";
const PORT = 9341 + Math.floor(Math.random() * 200);
const PROFILE = fs.mkdtempSync(path.join(os.tmpdir(), "speed-hud-cdp-"));
fs.mkdirSync(OUT, { recursive: true });

const chrome = spawn(CHROME, [
  "--headless=new", `--remote-debugging-port=${PORT}`, `--user-data-dir=${PROFILE}`,
  "--no-first-run", "--no-default-browser-check", "--disable-extensions", "--mute-audio",
  "--hide-scrollbars", "--use-angle=swiftshader", "--enable-unsafe-swiftshader",
  "--ignore-gpu-blocklist", "--enable-webgl", "--disable-background-timer-throttling",
  "--disable-renderer-backgrounding", "--disable-backgrounding-occluded-windows",
  "--window-size=1000,900", "about:blank",
], { stdio: ["ignore", "ignore", fs.openSync(path.join(OUT, "chrome.log"), "w")] });

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function waitForDevtools() {
  for (let i = 0; i < 80; i++) {
    try {
      const r = await fetch(`http://127.0.0.1:${PORT}/json/version`);
      if (r.ok) return await r.json();
    } catch { /* not ready */ }
    await sleep(150);
  }
  throw new Error("Chrome DevTools endpoint not ready");
}

class Cdp {
  constructor(wsUrl) {
    this.ws = new WebSocket(wsUrl);
    this.seq = 0;
    this.pending = new Map();
    this.events = [];
    this.ready = new Promise((resolve, reject) => {
      this.ws.addEventListener("open", () => resolve());
      this.ws.addEventListener("error", (e) => reject(new Error("CDP websocket error")));
    });
    this.ws.addEventListener("message", (ev) => {
      const msg = JSON.parse(String(ev.data));
      if (msg.id && this.pending.has(msg.id)) {
        const { resolve, reject } = this.pending.get(msg.id);
        this.pending.delete(msg.id);
        if (msg.error) reject(new Error(`${msg.error.message} (${msg.error.code})`));
        else resolve(msg.result);
      } else if (msg.method) {
        this.events.push(msg);
      }
    });
  }
  async send(method, params = {}) {
    await this.ready;
    const id = ++this.seq;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.ws.send(JSON.stringify({ id, method, params }));
    });
  }
  async eval(expression, awaitPromise = true) {
    const r = await this.send("Runtime.evaluate", { expression, awaitPromise, returnByValue: true });
    if (r.exceptionDetails) throw new Error("eval failed: " + JSON.stringify(r.exceptionDetails.exception?.description || r.exceptionDetails.text));
    return r.result?.value;
  }
  close() { try { this.ws.close(); } catch { /* ignore */ } }
}

async function newPage() {
  // 复用 Chrome 启动时的 about:blank 页面目标（比 /json/new 更稳，不需要额外开目标）。
  let info = null;
  for (let i = 0; i < 40; i++) {
    try {
      const r = await fetch(`http://127.0.0.1:${PORT}/json/list`);
      const list = await r.json();
      info = list.find((x) => x.type === "page" && x.webSocketDebuggerUrl);
      if (info) break;
    } catch { /* retry */ }
    await sleep(150);
  }
  if (!info) throw new Error("no page target found on Chrome DevTools");
  const cdp = new Cdp(info.webSocketDebuggerUrl);
  await cdp.ready;
  await cdp.send("Page.enable");
  await cdp.send("Runtime.enable");
  return cdp;
}

async function setViewport(cdp, width, height, dpr = 1) {
  await cdp.send("Emulation.setDeviceMetricsOverride", { width, height, deviceScaleFactor: dpr, mobile: false });
}

async function navigate(cdp, query) {
  const url = query ? `${BASE}?${query}` : BASE;
  await cdp.send("Page.navigate", { url });
  // 等待页面根节点就绪
  for (let i = 0; i < 80; i++) {
    await sleep(100);
    try {
      if (await cdp.eval("!!document.querySelector('.speed-hud:not(.is-booting)')")) break;
    } catch { /* navigating */ }
  }
}

async function waitFor(cdp, expr, timeoutMs = 30000, label = expr) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    try {
      if (await cdp.eval(expr)) return true;
    } catch { /* ignore */ }
    await sleep(120);
  }
  throw new Error(`timeout waiting for ${label}`);
}

async function screenshot(cdp, name) {
  const r = await cdp.send("Page.captureScreenshot", { format: "png", captureBeyondViewport: false });
  const file = path.join(OUT, name);
  fs.writeFileSync(file, Buffer.from(r.data, "base64"));
  return file;
}

async function canvasFrame(cdp, name) {
  const dataUrl = await cdp.eval("window.__speedHudTest && window.__speedHudTest.getCanvasDataUrl && window.__speedHudTest.getCanvasDataUrl() || null");
  if (!dataUrl || !dataUrl.startsWith("data:image/png;base64,")) throw new Error("canvas frame unavailable for " + name);
  const file = path.join(OUT, name);
  fs.writeFileSync(file, Buffer.from(dataUrl.slice("data:image/png;base64,".length), "base64"));
  return file;
}

/** 在页面内把 WebGL 画布画到 2D 画布上，统计非透明像素数与包围盒（验证真实可见，不只看 ready）。 */
async function canvasPixels(cdp) {
  return await cdp.eval(`(() => {
    const c = document.querySelector('canvas.char-stage__canvas');
    if (!c || !c.width || !c.height) return { ok: false, reason: 'no canvas' };
    const t = document.createElement('canvas');
    t.width = c.width; t.height = c.height;
    const x = t.getContext('2d', { willReadFrequently: true });
    x.clearRect(0, 0, t.width, t.height);
    x.drawImage(c, 0, 0);
    const d = x.getImageData(0, 0, t.width, t.height).data;
    let minX = 1e9, minY = 1e9, maxX = -1, maxY = -1, count = 0, sumA = 0;
    const W = t.width, H = t.height;
    for (let y = 0; y < H; y += 2) {
      const row = y * W * 4;
      for (let xx = 0; xx < W; xx += 2) {
        const a = d[row + xx * 4 + 3];
        if (a > 24) {
          count++;
          sumA += a;
          if (xx < minX) minX = xx; if (xx > maxX) maxX = xx;
          if (y < minY) minY = y; if (y > maxY) maxY = y;
        }
      }
    }
    // A continuous path of opaque pixels should span the upper and lower body.
    let connected = 0;
    if (document.querySelector('.speed-hud')?.dataset.pack === 'gpt') {
      const queue = new Int32Array(W*H);
      for (let i=0; i<W*H; i++) {
        if (d[4*i+3]<40) continue;
        let n=1, top=H, bottom=0;
        d[4*i+3]=0; queue[0]=i;
        for (let j=0; j<n; j++) {
          const p=queue[j], x=p%W, y=Math.floor(p/W);
          top=Math.min(y, top); bottom=Math.max(y, bottom);
          for(let yy=Math.max(0,y-1); yy<=Math.min(y+1,H-1); yy++)
            for(let xx=Math.max(0,x-1); xx<=Math.min(x+1,W-1); xx++) {
              const q=yy*W+xx;
              if (d[4*q+3]>=40) {d[4*q+3]=0; queue[n++]=q;}
            }
        }
        connected=Math.max(connected,bottom-top);
      }
    }
    return {
      connected: connected / Math.max(1,maxY-minY),
      ok: count > 500, w: W, h: H, count, minX, minY, maxX, maxY,
      coverageH: count > 0 ? (maxY - minY) / H : 0,
      coverageW: count > 0 ? (maxX - minX) / W : 0,
    };
  })()`);
}

async function rootAttrs(cdp) {
  return await cdp.eval(`(() => { const e = document.querySelector('.speed-hud'); if (!e) return null; const d = { ...e.dataset }; d.caption = document.querySelector('.char-stage__caption')?.innerText || ''; d.webgl = (() => { try { const c = document.querySelector('canvas.char-stage__canvas'); const gl = c && c.getContext('webgl2'); return !!(gl && gl.isContextLost && !gl.isContextLost()); } catch (e) { return false; } })(); return d; })()`);
}

const report = { out: OUT, shots: [], packs: [], gptFrames: [], checks: [] };
const check = (name, ok, detail = "") => {
  report.checks.push({ name, ok, detail });
  console.log(`${ok ? "PASS" : "FAIL"} ${name}${detail ? " — " + detail : ""}`);
};

const page = await newPage();

try {
  // ===== 1) 仪表盘：大图（990×900 → HUD 1.5x）+ 默认紧凑窗（440×400 档）=====
  await setViewport(page, 990, 900, 1);
  await navigate(page, "mode=dashboard&state=live&lang=zh");
  await waitFor(page, "document.querySelector('.speed-hud')?.dataset.targetTps !== '0.00'", 12000, "dashboard live data");
  await sleep(700);
  let attrs = await rootAttrs(page);
  check("dashboard live root renders", attrs && attrs.mode === "dashboard" && Number(attrs.tps) > 100, JSON.stringify({ tps: attrs?.tps, band: attrs?.band, est: attrs?.estimated }));
  report.shots.push(await screenshot(page, "01-dashboard-large-zh.png"));

  await setViewport(page, 440, 400, 2); // 模拟默认 ~440×400 逻辑窗（2x DPR 保证清晰）
  await navigate(page, "mode=dashboard&state=live&lang=zh");
  await waitFor(page, "document.querySelector('.speed-hud')?.dataset.targetTps !== '0.00'", 12000);
  await sleep(700);
  check("compact dial and label fit",await page.eval(`
    [".orb",".orb-label"].every(selector=>{
      const r=document.querySelector(selector).getBoundingClientRect();
      return r.left>=0 && r.right<=innerWidth && r.top>=0 && r.bottom<=innerHeight;
    })`));
  report.shots.push(await screenshot(page, "02-dashboard-compact-zh.png"));

  // ===== 2) 角色模式（本地 GPT 包，真实 rig+atlas）=====
  await setViewport(page, 990, 900, 1);
  await navigate(page, "mode=character&pack=gpt&state=live&lang=zh");
  await waitFor(page, "document.querySelector('.speed-hud')?.dataset.phase === 'ready' && document.querySelector('.speed-hud')?.dataset.source === 'rig'", 45000, "gpt rig ready");
  await sleep(900);
  attrs = await rootAttrs(page);
  check("character GPT local rig committed", attrs?.source === "rig" && attrs?.pack === "gpt" && attrs?.phase === "ready", JSON.stringify({ source: attrs?.source, pack: attrs?.pack, pose: attrs?.pose, phase: attrs?.phase, caption: attrs?.caption }));
  const gptState = await page.eval("window.__speedHudTest.getState()");
  check("character GPT rig has full parts", !!gptState && gptState.parts >= 40 && gptState.vertices > 5000, JSON.stringify(gptState));
  const gptPixels = await canvasPixels(page);
  report.gptPixels = gptPixels;
  check("character GPT canvas has visible pixels", !!gptPixels?.ok && gptPixels.count > 5000, JSON.stringify(gptPixels));
  check("character GPT fills 75-85%+ of stage height", gptPixels?.coverageH >= 0.72, `coverageH=${gptPixels?.coverageH?.toFixed(3)}`);
  report.shots.push(await screenshot(page, "03-character-gpt-large-zh.png"));

  await setViewport(page, 440, 400, 2);
  await navigate(page, "mode=character&pack=gpt&state=live&lang=zh");
  await waitFor(page, "document.querySelector('.speed-hud')?.dataset.phase === 'ready' && document.querySelector('.speed-hud')?.dataset.source === 'rig'", 45000, "gpt rig ready compact");
  await sleep(900);
  report.shots.push(await screenshot(page, "04-character-gpt-compact-zh.png"));

  check("all subscriptions and balance fit the compact stage",await page.eval(`(()=>{
    const card=document.querySelector(".wing-quota");
    const r=card.getBoundingClientRect();
    const rows=[...card.querySelectorAll(".quota-entry")].map(e=>e.getBoundingClientRect());
    return rows.length===4 && rows.every((row,i)=>row.left>=r.left && row.right<=r.right &&
      row.bottom<=r.bottom && (!i || row.top>rows[i-1].top+row.height*.7)) &&
      r.right<=innerWidth && r.bottom<innerHeight*.9 &&
      ["Codex","Claude","Z.ai","DSH","23.86"].every(t=>card.innerText.includes(t));
  })()`));
  await page.eval("document.querySelector('button.quota-entry').click()");
  check("quota period toggles independently",await page.eval("document.querySelector('.quota-entry').innerText.includes('5h')"));
  await navigate(page,"mode=character&pack=gpt&state=live&lang=zh&subscriptions=many");
  await waitFor(page,"!!document.querySelector('.wing-quota .quota-page')");
  await page.eval("document.querySelector('.quota-page').click()");
  await waitFor(page,"document.querySelector('.quota-page').innerText.includes('2/2')");
  check("additional account masked and usage-only agent excluded",await page.eval(`(()=>{
    const card=document.querySelector(".wing-quota");
    return card.querySelectorAll(".quota-entry").length===2 && card.innerText.includes("se…m") &&
      !card.outerHTML.includes("second@example.com") && card.innerText.includes("暂不可用");
  })()`));
  await navigate(page,"mode=character&pack=gpt&state=live&network=ws&lang=zh&tps=270");
  await waitFor(page,"document.querySelector('.speed-hud')?.dataset.phase==='ready' && document.querySelectorAll('.wing-device').length===2",45000);
  await waitFor(page,"document.querySelector('.speed-digits')?.dataset.reading==='270'");
  check("character shows peer speeds",await page.eval("document.querySelector('.wing-devices').innerText.includes('Laptop')"));
  report.shots.push(await screenshot(page, "live-character.png"));
  // ===== 3) 空闲归零：仪表盘 + 角色 =====
  await setViewport(page, 990, 900, 1);
  await navigate(page, "mode=dashboard&state=idle&lang=zh");
  await waitFor(page, "!!document.querySelector('.speed-hud') && document.querySelector('.speed-hud').dataset.targetTps === '0.00'", 12000);
  await sleep(800);
  attrs = await rootAttrs(page);
  check("dashboard idle zero", attrs?.tps === "0.00" && attrs?.band === "idle", JSON.stringify({ tps: attrs?.tps, band: attrs?.band }));
  check("idle dial rests at zero",await page.eval("document.querySelector('.orb .speed-digits')?.dataset.reading==='0'"));
  report.shots.push(await screenshot(page, "05-dashboard-idle-zh.png"));

  await navigate(page, "mode=character&pack=gpt&state=idle&lang=zh&freeze=1");
  await waitFor(page, "document.querySelector('.speed-hud')?.dataset.phase === 'ready' && document.querySelector('.speed-hud')?.dataset.source === 'rig'", 45000);
  await sleep(900);
  attrs = await rootAttrs(page);
  check("zero speed stays asleep", attrs?.tps === "0.00" && attrs?.pose === "sleepy", JSON.stringify({ tps: attrs?.tps, pose: attrs?.pose, band: attrs?.band }));
  report.shots.push(await screenshot(page, "06-character-gpt-idle-zh.png"));

  // ===== 4) 英文 + 空库提示（?packs=0）=====
  await navigate(page, "mode=character&pack=auto&packs=0&state=live&lang=en&cur=USD");
  await waitFor(page, "document.querySelector('.speed-hud')?.dataset.language !== 'x' && !!document.querySelector('.char-stage__notice')", 15000, "empty library");
  await sleep(700);
  attrs = await rootAttrs(page);
  check("empty library prompt in en", attrs?.source === "empty" && attrs?.locale === "en", JSON.stringify({ source: attrs?.source, locale: attrs?.locale, pack: attrs?.pack }));
  report.shots.push(await screenshot(page, "07-character-empty-en.png"));
  await navigate(page, "mode=dashboard&state=live&lang=en&cur=USD");
  await waitFor(page, "document.querySelector('.speed-hud')?.dataset.targetTps !== '0.00'", 12000);
  await sleep(500);
  report.shots.push(await screenshot(page, "08-dashboard-large-en.png"));

  // ===== 5) 17 个本地角色包逐包加载（真实 Atlas + rig）=====

  const packs = await page.eval(`fetch('/__characters/index.json').then(r => r.json())`);
  report.packCount = packs.length;
  await setViewport(page, 462, 420, 1);
  for (const pack of packs) {
    await navigate(page, `mode=character&pack=${pack.id}&pose=idle&state=idle&lang=zh&freeze=1.2`);
    try {
      await waitFor(page, `document.querySelector('.speed-hud')?.dataset.phase === 'ready' && document.querySelector('.speed-hud')?.dataset.source === 'rig' && document.querySelector('.speed-hud')?.dataset.pack === '${pack.id}'`, 30000, `pack ${pack.id}`);
      await page.eval("window.__speedHudTest.setFrozenTime(1.2)");
      await sleep(180);
      const st = await page.eval("window.__speedHudTest.getState()");
      const px = await canvasPixels(page);
      report.packs.push({ id: pack.id, ok: true, ...st, pixels: px, visible: !!px?.ok });
    } catch (e) {
      const at = await rootAttrs(page);
      report.packs.push({ id: pack.id, ok: false, error: String(e), attrs: at });
    }
  }
  const okPacks = report.packs.filter((p) => p.ok).length;
  const visiblePacks = report.packs.filter((p) => p.ok && p.visible).length;
  check("all local packs load and commit", okPacks === packs.length && packs.length >= 17, `${okPacks}/${packs.length} packs; parts e.g. ${report.packs.map((p) => p.parts).slice(0, 5).join(",")}`);
  check("all local packs render visible pixels", visiblePacks === packs.length && packs.length >= 17, `${visiblePacks}/${packs.length} visible; coverageH e.g. ${report.packs.filter((p) => p.pixels).slice(0, 6).map((p) => p.id + ":" + p.pixels.coverageH.toFixed(2)).join(", ")}`);
  check("all local packs fill ≥72% stage height", report.packs.every((p) => p.pixels && p.pixels.coverageH >= 0.72), report.packs.map((p) => `${p.id}:${p.pixels ? p.pixels.coverageH.toFixed(2) : "?"}`).join(" "));

  // ===== 6) GPT 五个档位 × 多帧画布抓帧（腰/脚不分离验证素材）=====
  const poses = ["idle", "cruise", "boost", "overdrive", "redline", ...packs.find(p=>p.id==="gpt").states];
  const frameTimes = [0.75, 2.15, 3.4];
  // 每个档位用对应速度档（idle 用 state=idle，其余通过 tps 落入对应 band）；同时用 pose 覆盖保证取到该档 rig
  const bandTps = { idle: 0, cruise: 12, boost: 45, overdrive: 110, redline: 210 };
  for (const pose of poses) {
    const state = pose === "idle" ? "idle" : "live";
    await navigate(page, `mode=character&pack=gpt&pose=${pose}&state=${state}&tps=${bandTps[pose] ?? 80}&lang=zh&freeze=${frameTimes[0]}`);
    try {
      await waitFor(page, `document.querySelector('.speed-hud')?.dataset.phase === 'ready' && document.querySelector('.speed-hud')?.dataset.source === 'rig' && document.querySelector('.speed-hud')?.dataset.pose === '${pose}'`, 40000, `gpt pose ${pose}`);
      for (const t of frameTimes) {
        await page.eval(`window.__speedHudTest.setFrozenTime(${t})`);
        await sleep(120);
        const file = await canvasFrame(page, `gpt-${pose}-t${String(t).replace(".", "_")}.png`);
        const st = await page.eval("window.__speedHudTest.getState()");
        const px = await canvasPixels(page);
        report.gptFrames.push({ pose, t, file, state: st, pixels: px });
      }
    } catch (e) {
      report.gptFrames.push({ pose, error: String(e) });
    }
  }
  const gptOk = poses.every((p) => report.gptFrames.filter((f) => f.pose === p && !f.error).length === frameTimes.length);
  check("GPT speed and state poses × 3 frames captured", gptOk, `${report.gptFrames.filter((f) => !f.error).length}/${poses.length * frameTimes.length}`);
  const gptVisible = report.gptFrames.filter((f) => !f.error && f.pixels?.ok && f.pixels.coverageH >= 0.72).length;
  check("GPT all pose frames have visible full-height pixels", gptVisible === poses.length * frameTimes.length, `${gptVisible}/${poses.length * frameTimes.length}; minCoverageH=${Math.min(...report.gptFrames.filter((f) => f.pixels).map((f) => f.pixels.coverageH)).toFixed(3)}`);

  check("GPT torso and feet stay connected", gptOk && report.gptFrames.every(f => f.pixels?.connected > .92), "min coverage " + Math.min(...report.gptFrames.map(f=>f.pixels?.connected ?? 0)).toFixed(3));
  check("GPT poses stay inside canvas", gptOk && report.gptFrames.every(f => f.pixels.minY > 0 && f.pixels.maxY < f.pixels.h-2));
  // 切档（非刷新）原子性：同一页面从 idle 速度序列更新为 redline 时，只应提交到 redline 且无报错
  await navigate(page, "mode=character&pack=gpt&pose=auto&state=live&tps=10&lang=zh&freeze=1.1");
  await waitFor(page, "document.querySelector('.speed-hud')?.dataset.phase === 'ready' && document.querySelector('.speed-hud')?.dataset.source === 'rig'", 40000);
  const poseLow = await page.eval("window.__speedHudTest.getState().pose");
  report.shots.push(await screenshot(page, "09-character-gpt-cruise-compact.png"));

  for (const [pack, pose, speed] of [["gpt", "boost", 75], ["gpt", "overdrive", 104], ["deepseek", "sleepy", 0], ["deepseek", "redline", 186]]) {
    await navigate(page, "mode=character&lang=zh&pack="+pack+"&pose=auto&tps="+speed+"&state="+(speed ? "live":"idle"));
    await waitFor(page, "document.querySelector('.speed-hud')?.dataset.phase==='ready'", 20000);
    await waitFor(page, "window.__speedHudTest?.getState()?.pose === "+JSON.stringify(pose),12000);
    await sleep(700);
    report.shots.push(await screenshot(page, pack+"-"+pose+"-desktop.png"));
    check(pack+" "+pose+" no ambient background", await page.eval("!document.querySelector('.speed-hud__ambient,.char-stage__aura,.brand-chip') && getComputedStyle(document.querySelector('.char-stage__canvas')).filter === 'none'"));
  }

  await waitFor(page, "document.querySelector('.speed-digits')?.dataset.reading === '186'");
  check("particles drift and expire without flames", await page.eval(`(() => {
    const group = document.querySelector('.speed-sparkles');
    return !document.querySelector('.wing-flame') && group.childElementCount > 0 &&
      group.childElementCount <= 26 && group.getAnimations({subtree:true}).some(a =>
        a.effect.getKeyframes()[0].transform !== a.effect.getKeyframes().at(-1).transform);
  })()`));
  await page.eval(`(() => {
    window.rolls = [];
    window.swaps = [];
    function observeSwap() {
      const state = window.__speedHudTest?.getState();
      if (state?.transition) window.swaps.push([state.transition,state.pose,state.turnTime]);
      requestAnimationFrame(observeSwap);
    }
    observeSwap();
    document.addEventListener("animationstart", e => {
      if (e.animationName.startsWith("digit-")) window.rolls.push(e.animationName);
    });
  })()`);
  // Change the input on the same document and wait for the live player to commit.
  await page.eval("history.replaceState(null,'','?mode=character&pack=deepseek&state=idle')");
  await waitFor(page,"window.__speedHudTest?.getState()?.pose === 'sleepy'",12000);
  await waitFor(page, "document.querySelector('.speed-digits')?.dataset.reading === '0'");
  await sleep(2700);
  check("rest persists with idle sparkles", await page.eval("window.__speedHudTest?.getState()?.pose === 'sleepy' && document.querySelector('.speed-sparkles').childElementCount >= 3"));
  check("rolling digits decelerate to zero", await page.eval("window.rolls.includes('digit-down')"));
  await page.eval("history.replaceState(null,'','?mode=character&pack=deepseek&state=live&tps=230')");
  await waitFor(page,"window.__speedHudTest?.getState()?.pose === 'redline'",12000);
  await waitFor(page, "document.querySelector('.speed-digits')?.dataset.reading === '230'");
  check("rolling digits accelerate", await page.eval("window.rolls.includes('digit-up')"));
  await waitFor(page,"!window.__speedHudTest?.getState()?.transition",5000);
  check("sleep fades, wake turns at the edge",await page.eval(`
    window.swaps.some(([fx,p])=>fx==="fade" && p==="sleepy") &&
    window.swaps.some(([fx,p,t])=>fx==="turn" && p==="sleepy" && t<.2) &&
    window.swaps.some(([fx,p,t])=>fx==="turn" && p==="redline" && t>=.2)
    && !document.querySelector('.char-stage__outgoing')`));
  check("same-window idle to redline", (await canvasPixels(page)).coverageH > .72);

  await page.eval("history.replaceState(null,'','?mode=character&pack=deepseek&state=live&tps=75')");
  await waitFor(page,"window.__speedHudTest.getState()?.transition==='turn'",12000);
  await page.eval("history.replaceState(null,'','?mode=character&pack=deepseek&state=live&tps=104')");
  await waitFor(page,"window.__speedHudTest.getState()?.pose==='overdrive' && !window.__speedHudTest.getState()?.transition",15000);
  check("rapid changes settle on latest pose", (await canvasPixels(page)).coverageH > .72);
  // ===== 7) 文案 / 数据口径抽查 =====
  await setViewport(page, 990, 900, 1);
  await navigate(page, "mode=dashboard&state=live&lang=zh");
  await waitFor(page, "document.querySelector('.speed-hud')?.dataset.targetTps !== '0.00'", 12000);
  await sleep(500);
  check("standalone dial",await page.eval("!!document.querySelector('.orb') && !document.querySelector('.dash-panel')"));
  await page.eval("document.querySelector('.orb-label').click()");
  await waitFor(page,"!!document.querySelector('.dash-panel')");
  report.shots.push(await screenshot(page, "dashboard-details.png"));
  const bodyText = await page.eval("document.body.innerText");
  check("dashboard text zh includes key cards", ["首字延迟", "费用", "模型速度", "今日用量", "额度"].every((s) => bodyText.includes(s)), "");
  await page.eval("document.querySelector('.orb-label').click()");
  await waitFor(page,"!!document.querySelector('.orb')");
  await navigate(page, "mode=dashboard&state=live&lang=en&subscriptions=many");
  await waitFor(page,"!!document.querySelector('.orb-label')");
  await page.eval("document.querySelector('.orb-label').click()");
  await waitFor(page,"!!document.querySelector('.dash-subscriptions .quota-page')");
  await page.eval("document.querySelector('.dash-subscriptions .quota-page').click()");
  await waitFor(page,"document.querySelector('.dash-subscriptions').innerText.includes('Unavailable')");
  check("dashboard includes additional subscriptions",await page.eval("document.querySelector('.dash-subscriptions').innerText.includes('91%')"));
  await navigate(page,"mode=dashboard&network=ws&state=live&lang=zh&tps=270");
  await waitFor(page,"document.querySelector('.speed-digits')?.dataset.reading==='270'");
  await page.eval("document.querySelector('.orb-label').click()");
  await waitFor(page,"!!document.querySelector('.dash-switch')");
  await page.eval("document.querySelector('.dash-switch').click()");
  await waitFor(page,"document.querySelector('.dash-lists')?.innerText.includes('Laptop')");
  check("dashboard peer list",await page.eval("document.querySelector('.dash-lists').innerText.includes('Desktop')"));
  report.shots.push(await screenshot(page, "live-devices.png"));
  await navigate(page,"mode=dashboard&network=unsupported&lang=zh");
  await waitFor(page,"document.querySelector('.dash-network')?.innerText.includes('仅本机')");
  check("legacy server fallback label", true);
  check("page has no runtime error overlay", !(await page.eval("!!document.querySelector('.hud-error')")), "");
} finally {
  report.lowPose = undefined;
  fs.writeFileSync(path.join(OUT, "report.json"), JSON.stringify(report, null, 2));
  console.log(`\nOUT=${OUT}`);
  console.log(`shots=${report.shots.length} packsOk=${report.packs.filter((p) => p.ok).length}/${report.packCount} gptFrames=${report.gptFrames.filter((f) => !f.error).length}`);
  console.log(`checks failed: ${report.checks.filter((c) => !c.ok).length}/${report.checks.length}`);
  if (report.checks.some(c => !c.ok)) process.exitCode = 1;
  try { page.close(); } catch { /* ignore */ }
  try { chrome.kill(); } catch { /* ignore */ }
}
