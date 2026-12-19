#!/usr/bin/env node
/**
 * 速度悬浮窗针对性逻辑测试（Node + esbuild 直接加载 TS 纯逻辑模块，不依赖浏览器 / Tauri）：
 *  - 17 家厂商 + 别名解析（覆盖 provider / modelId / 网关回退）
 *  - 最快模型自动 / 手选固定 / 缺包回退 / 空闲保持
 *  - 速度档位阈值、pose 回退、PoseDirector 防抖、SpeedSmoother 空闲归零
 *  - rig 骨骼矩阵/蒙皮纯逻辑（合成 rig + 可选：与上游 Python 参考实现交叉校验）
 *  - 数字格式化、账号脱敏、中英设置词典键集一致
 *
 * 用法：node scripts/speed-hud-logic-tests.mjs
 * 可选：SPEED_HUD_PYTHON=<python带numpy> SPEED_HUD_UPSTREAM_REF=<.../characters/reference>
 */
import { build } from "esbuild";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL, fileURLToPath } from "node:url";
import { execFileSync } from "node:child_process";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), "speed-hud-logic-"));
let passed = 0;
let failed = 0;
function ok(cond, name, detail = "") {
  if (cond) { passed++; console.log(`PASS ${name}`); }
  else { failed++; console.log(`FAIL ${name}${detail ? " — " + detail : ""}`); }
}
function eq(a, b, name) { ok(Object.is(a, b), name, `got ${JSON.stringify(a)} want ${JSON.stringify(b)}`); }
function near(a, b, eps, name) { ok(Math.abs(a - b) <= eps, name, `got ${a} want ${b}±${eps}`); }

// 打包纯 TS 模块（无 React / Tauri 依赖）
const entry = path.join(TMP, "entry.ts");
fs.writeFileSync(entry, [
  `export * as vendors from ${JSON.stringify(path.join(ROOT, "src/speed/vendors.ts"))};`,
  `export * as model from ${JSON.stringify(path.join(ROOT, "src/speed/speedModel.ts"))};`,
  `export * as fmt from ${JSON.stringify(path.join(ROOT, "src/speed/format.ts"))};`,
  `export { stabilizeLegSeams } from ${JSON.stringify(path.join(ROOT, "src/speed/rig/legSeams.ts"))};`,
  `export { applyTurn, canTurn } from ${JSON.stringify(path.join(ROOT, "src/speed/rig/poseSwitch.ts"))};`,
  `export { CharacterMotion } from ${JSON.stringify(path.join(ROOT, "src/speed/rig/motion.ts"))};`,
  `export * as rig from ${JSON.stringify(path.join(ROOT, "src/speed/rig/rigModel.ts"))};`,
  `export { maskAccountText } from ${JSON.stringify(path.join(ROOT, "src/speed/mask.ts"))};`,
  `export { speedHud, speedHudEn } from ${JSON.stringify(path.join(ROOT, "src/i18n/dicts/speedHud.ts"))};`,
].join("\n"));
const outfile = path.join(TMP, "bundle.mjs");
await build({ entryPoints: [entry], bundle: true, format: "esm", platform: "node", outfile, logLevel: "silent" });
const { stabilizeLegSeams, applyTurn, canTurn, CharacterMotion, vendors, model, fmt, rig, maskAccountText, speedHud, speedHudEn } = await import(pathToFileURL(outfile).href);

// Render the real HUD components with no speed sample. Session and stream
// counts must remain visible independently of the rolling token window.
const hudFile = path.join(TMP, "activity.cjs");
await build({
  stdin: { resolveDir: ROOT, contents: `
    import {createElement} from "react";
    import {renderToStaticMarkup} from "react-dom/server";
    import {Wings} from "./src/speed/Wings";
    import {Dashboard} from "./src/speed/Dashboard";
    import {makeT} from "./src/speed/i18n";
    import {CharacterCredit, CharacterThanks, libraryRows} from "./src/speed/CharacterCredits";
    export function renderCredits(locale, packs) {
      return {
        thanks: renderToStaticMarkup(createElement(CharacterThanks, {locale})),
        cards: libraryRows(packs).map(({credit,pack}) => renderToStaticMarkup(
          createElement(CharacterCredit, {credit,locale,upstream: !pack || pack.origin === "agenthud"})))
      };
    }
    export function renderActivity(locale, activeSessions, activeStreams, outputUsdPerSec = null) {
      const t = makeT(locale);
      const snapshot = {activeSessions, activeStreams, outputUsdPerSec, models: [], totalTps: 0,
        performance: {}, today: {tokens: 100, currency: "USD", cost: 3}};
      const props = {snapshot, t, locale, reduced: true, speed: 0, band: "idle", history: [], fallback: "GPT"};
      return [Wings, Dashboard].map(component =>
        renderToStaticMarkup(createElement(component, props)).replace(/<[^>]*>/g, ""));
    }
  ` },
  platform: "node", format: "cjs", jsx: "automatic", bundle: true,
  loader: {".css": "empty"}, outfile: hudFile,
});
const {renderActivity, renderCredits} = (await import(pathToFileURL(hudFile).href)).default;
for (const locale of ["zh","en"]) {
  const [priced] = renderActivity(locale, 1, 2, 0.0022);
  ok(priced.includes("≈$0.0022/s") && priced.includes("$3.00"), "instant output and daily cost stay separate "+locale);
  ok(!renderActivity(locale, 1, 2)[0].includes("≈$0.0000/s"), "no artificial zero cost "+locale);
  for (const [sessions, streams] of [[3,0],[1,2],[0,0]]) {
    const [wing, dial] = renderActivity(locale, sessions, streams);
    const zh = locale === "zh";
    const label = locale+" "+sessions+"/"+streams;
    ok(wing.includes(sessions+(zh?" 个活跃会话":" active sessions")), "character sessions "+label);
    if (sessions) ok(wing.includes((zh?"并发 ":"Streams ")+streams), "character streams "+label);
    ok(dial.includes((zh?"活跃会话 ":"Active sessions ")+sessions+(zh?" · 并发流 ":" · Streams ")+streams),
      "gauge activity "+label);
  }
}

// ============ 1) 厂商与别名 ============
eq(vendors.VENDORS.length, 17, "17 vendors defined");
const vendorCases = [
  ["claude-opus-4-5", "anthropic", "anthropic"],
  ["claude-sonnet-4-5-20250929", "", "anthropic"],
  ["deepseek-v4.1-flash", "opencode-go", "deepseek"],
  ["DeepSeek-R1", "", "deepseek"],
  ["gemini-3-pro-preview", "google", "google"],
  ["gemma-3-27b", "", "google"],
  ["glm-5.3-flash", "", "zhipu"],
  ["glm-5.4", "account:bigmodel-individual-coding-plan", "zhipu"],
  ["gpt-6.3-astra", "codex", "openai"],
  ["o3-mini", "", "openai"],
  ["gpt-oss-120b", "", "openai"],
  ["grok-4", "xai", "xai"],
  ["hunyuan-turbos-latest", "tencent", "tencent"],
  ["jev-1", "", "jev"],
  ["kimi-k2-thinking", "moonshot", "moonshot"],
  ["kimi-for-coding", "", "moonshot"],
  ["llama-4-scout", "meta", "meta"],
  ["meta-llama/Llama-3.3-70B", "", "meta"],
  ["MiniMax-M2", "minimax", "minimax"],
  ["abab6.5s-chat", "", "minimax"],
  ["mistral-large-latest", "mistral", "mistral"],
  ["codestral-25.08", "", "mistral"],
  ["sonar-pro", "perplexity", "perplexity"],
  ["qwen3.6-max", "dashscope", "alibaba"],
  ["Qwen/Qwen3-235B", "openrouter", "alibaba"],
  ["qwq-32b", "", "alibaba"],
  ["rwkv-7-g1", "", "rwkv"],
  ["doubao-seed-1.6", "bytedance", "bytedance"],
  ["seed-oss-36b", "volcengine", "bytedance"],
  ["ernie-4.5-turbo", "baidu", "baidu"],
  ["wenxin-4.5", "", "baidu"],
];
for (const [modelId, provider, want] of vendorCases) {
  const v = vendors.resolveVendor(modelId, provider);
  eq(v?.id ?? null, want, `resolveVendor(${modelId}, ${provider || "-"}) → ${want}`);
}
eq(vendors.resolveVendor("totally-unknown-model-xyz", "some-gateway"), null, "unknown model/provider → null");
eq(vendors.resolveVendor("claude-any", "openrouter")?.id ?? null, "anthropic", "gateway provider falls back to model");
// 上游 17 个角色包 id → 厂商
for (const packId of ["claude", "deepseek", "gemini", "glm", "gpt", "grok", "hunyuan", "jev", "kimi", "llama", "minimax", "mistral", "perplexity", "qwen", "rwkv", "seed", "wenxin"]) {
  const v = vendors.vendorForPack({ id: packId, vendors: [] });
  ok(!!v && v.packId === packId, `vendorForPack(${packId}) → ${v?.id}`);
}
// 用本机真实 manifest 核对 17 个包 vendors 映射（若目录存在）
const charsDir = process.env.AGENTHUD_CHARACTERS || path.join(os.homedir(), ".agenthud", "characters");
if (fs.existsSync(charsDir)) {
  let mapped = 0;
  let total = 0;
  for (const dir of fs.readdirSync(charsDir)) {
    const mf = path.join(charsDir, dir, "manifest.json");
    if (!fs.existsSync(mf)) continue;
    const m = JSON.parse(fs.readFileSync(mf, "utf8"));
    total++;
    const v = vendors.vendorForPack({ id: m.id, vendors: m.vendors || [] });
    if (v && v.packId === m.id) mapped++;
    const byVendor = (m.vendors || []).map((pv) => vendors.VENDORS.find((x) => x.manifestVendors.includes(String(pv).toLowerCase()))?.packId);
    if (m.vendors?.length) ok(byVendor.every((x) => x === m.id), `real manifest ${m.id} vendors ${JSON.stringify(m.vendors)} map back to ${m.id}`);
  }
  eq(mapped, total, `real local manifests mapped (${mapped}/${total})`);
} else {
  console.log("SKIP AgentHUD library (directory not found)");
}

// ============ 2) 角色选择 ============
const mkPack = (id, vendorList) => ({
  id, dir: "C:/x/" + id, origin: "agent-speed",
  name: { "zh-Hans": id + "娘", en: id + "-chan" }, vendors: vendorList, accent: "#123456",
  artist: null, license: null, packVersion: 4, poses: ["idle", "cruise", "boost", "overdrive", "redline"], states: [], previewPath: null,
});
const packs = [
  mkPack("gpt", ["openai"]), mkPack("claude", ["anthropic"]), mkPack("deepseek", ["deepseek"]),
  mkPack("qwen", ["alibaba"]), mkPack("kimi", ["moonshot"]), mkPack("jev", []),
];
const mkSnap = (models) => ({
  ts: 1, windowMs: 6000, totalTps: models.reduce((a, m) => a + m.tps, 0), estimated: false,
  activeStreams: 1, activeSessions: 1, models,
  performance: { ttftAvgMs: null, ttftMinMs: null, ttftSamples: 0, activeRequests: 0, activeSessions: 0, peakModelTps: null },
  today: null, quota: null,
});
const gptModel = { modelId: "gpt-6.3-astra", provider: "codex", source: "codex", tps: 46, measuredTps: 46, estimatedTps: 0, estimated: false, streams: 2, sessions: 1, lastEndMs: 1, ttftMs: 400, generation: true };
const dsModel = { modelId: "deepseek-v4.1-flash", provider: "opencode-go", source: "dsh", tps: 119, measuredTps: 64, estimatedTps: 55, estimated: true, streams: 3, sessions: 2, lastEndMs: 1, ttftMs: 300, generation: true };
const snap = mkSnap([dsModel, gptModel]);
const custom = mkPack("my-gpt", ["openai"]);
eq(model.selectCharacter([...packs,custom], snap, custom.id).pack?.id, custom.id, "custom same-vendor pack can be pinned");
ok(model.pinOptions([...packs,custom]).some(o => o.value === custom.id), "custom same-vendor pack has its own option");
eq(model.selectCharacter([],mkSnap([]),null).vendor.packId, "gpt", "clean install uses GPT when idle");
eq(model.selectCharacter([],snap,null).vendor.packId, "deepseek", "fresh install targets the fastest vendor");
const newVendor = { ...vendors.AGENT_VENDOR, id:"new-model", packId:"new-model", aliases:["nextgen"] };
const remoteVendors = [...vendors.VENDORS, newVendor];
const newSnap = mkSnap([{...dsModel,modelId:"nextgen-3",provider:"gateway"}]);
eq(model.selectCharacter([],newSnap,null,null,remoteVendors).vendor.packId,"new-model","new alias targets an uninstalled pack");
eq(model.selectCharacter([],snap,"new-model",null,remoteVendors).vendor.packId,"new-model","pin new remote ID before downloading");
const localNew = mkPack("new-model",[]);
eq(model.selectCharacter([localNew],newSnap,null,null,remoteVendors).pack,localNew,"new pack resolves after install");
eq(model.pinOptions([localNew],remoteVendors).filter(o=>o.value==="new-model").length,1,"single pin option after install");
eq(model.selectCharacter([localNew],snap,"new-model",null,vendors.VENDORS).pack,localNew,"delisting preserves local pin");
const catalog = JSON.parse(fs.readFileSync(path.join(ROOT, "src-tauri/src/speed_hud/catalog.json"),"utf8"));
eq(catalog.map(p=>p.id).sort().join(","), vendors.VENDORS.map(v=>v.packId).sort().join(","), "all 17 vendors have verified download metadata");

for (const locale of ["zh", "en"]) {
  const {cards, thanks} = renderCredits(locale, []);
  eq(cards.length, 17, locale+" credits before downloading");
  ok(cards.every((card,i) => card.includes('href="'+catalog[i].artist.url+'"') && card.includes("ZipZipPipe")), locale+" individual art links");
  eq(cards.filter(card => card.includes("CC BY-NC-SA")).length, 1, locale+" only one CC pack");
  const deep = cards[catalog.findIndex(p=>p.id==="deepseek")];
  ok(deep.includes("上善无形") && deep.includes('href="https://creativecommons.org/licenses/by-nc-sa/4.0/"'), locale+" original designer and license link");
  ok(thanks.includes("ZipZipPipe") && thanks.includes("zoefix") && thanks.includes("github.com/zoefix/agent-speed"), locale+" project credits");
  const installed = renderCredits(locale, [{id:"gpt", origin:"agenthud",artist:"New artist",license:"Updated terms"}]).cards;
  ok(installed.length===17 && installed[0].includes("Updated terms") && installed[0].includes("New artist"), locale+" installed manifest takes precedence");
  const own = renderCredits(locale, [{id:"gpt",origin:"extra",artist:{name:"Custom",url:"javascript:alert(1)"},license:null}]).cards;
  ok(own.length===18 && own[0].includes("Custom") && !own[0].includes("href=") && !own[0].includes("ZipZipPipe"), locale+" custom credits stay separate and safe");
}

let c = model.selectCharacter(packs, snap, null);
eq(c.pack?.id, "deepseek", "auto selects pack of fastest model vendor");
eq(c.vendor.id, "deepseek", "auto vendor = fastest vendor");
eq(c.pinned, false, "auto not pinned");
c = model.selectCharacter(packs, snap, "openai");
eq(c.pack?.id, "gpt", "pin vendor openai → gpt pack even if not fastest");
eq(c.pinned, true, "pin marks pinned");
c = model.selectCharacter(packs, snap, "claude");
eq(c.pack?.id, "claude", "pin vendor claude → claude pack");
c = model.selectCharacter(packs, snap, "qwen");
eq(c.pack?.id, "qwen", "pin vendor qwen (alibaba) → qwen pack");
c = model.selectCharacter(packs, snap, "jev");
eq(c.pack?.id, "jev", "pin jev → local jev pack with empty manifest vendors");
c = model.selectCharacter(packs, snap, "mistral");
eq(c.pack, null, "pin vendor without local pack → no pack");
eq(c.vendor.id, "mistral", "missing pack keeps the download target");
c = model.selectCharacter(packs, mkSnap([]), null, vendors.getVendor("mistral"));
eq(c.pack, null, "idle + lastVendor mistral (no pack) → fallback");
eq(c.vendor.id, "mistral", "idle keeps lastVendor");
c = model.selectCharacter(packs, mkSnap([]), null, vendors.getVendor("google"));
eq(c.vendor.id, "google", "idle keeps lastVendor google even without pack");
c = model.selectCharacter(packs, mkSnap([]), null, null);
eq(c.vendor.id, "openai", "idle with no history selects GPT");
c = model.selectCharacter(packs, mkSnap([{ ...dsModel, modelId: "unknown-xyz", provider: "mystery-gateway" }]), null);
eq(c.pack?.id, "gpt", "unknown model uses GPT");
eq(c.vendor.id, "openai", "default download target is GPT");
eq(model.fastestVendor(mkSnap([])), null, "no active model → no fastest vendor");
eq(model.fastestModel(snap)?.modelId, "deepseek-v4.1-flash", "fastest model picked by tps");
// pin options cover 17 vendors + unmapped packs
const opts = model.pinOptions([...packs, mkPack("mystery", ["unknownvendor"])]);
eq(opts.filter((o) => o.vendor).length, 17, "pin options include 17 vendors");
eq(opts.filter((o) => !o.vendor).map((o) => o.value).join(","), "mystery", "unmapped packs appear as extra pin options");

// ============ 3) 档位 / 防抖 / 平滑 / 回退 ============
eq(model.bandForTps(0, true), "idle", "tps 0 → idle");
eq(model.bandForTps(10, false), "idle", "inactive → idle even with tps");
eq(model.bandForTps(0.74, true), "idle", "0.74 → idle");
eq(model.bandForTps(0.75, true), "cruise", "0.75 → cruise");
eq(model.bandForTps(27.9, true), "cruise", "27.9 → cruise");
eq(model.bandForTps(28, true), "boost", "28 → boost");
eq(model.bandForTps(80, true), "overdrive", "80 → overdrive");
eq(model.bandForTps(170, true), "redline", "170 → redline");
eq(model.pickAvailablePose(["idle", "boost", "redline"], "overdrive"), "boost", "missing pose falls back to nearest lower band");
eq(model.pickAvailablePose(["idle", "cruise"], "redline"), "cruise", "redline missing → nearest lower available");
eq(model.pickAvailablePose(["boost", "idle"], "cruise"), "idle", "cruise missing → idle below");
eq(model.pickAvailablePose(["overdrive"], "cruise"), "overdrive", "no lower available → nearest higher");
const dir = new model.PoseDirector("idle");
eq(dir.update("boost", 1000), "idle", "director: first change arms candidate only");
eq(dir.update("boost", 1200), "idle", "director: 200ms < 350ms up-dwell");
eq(dir.update("boost", 1360), "boost", "director: up-dwell 360ms commits");
eq(dir.update("idle", 3000), "boost", "director: down change arms candidate");
eq(dir.update("idle", 3500), "boost", "director: 500ms < 600ms idle/fast-down dwell");
eq(dir.update("idle", 3610), "idle", "director: idle down-dwell 610ms commits (fast idle zero)");
eq(dir.update("idle", 5000), "idle", "director: same target stable");
eq(dir.update("cruise", 5100), "idle", "director: candidate armed");
eq(dir.update("boost", 5300), "idle", "director: target change resets candidate timer");
eq(dir.update("boost", 5460), "idle", "director: 160ms stable still waiting");
eq(dir.update("boost", 5660), "boost", "director: commits after stable 360ms");
const dir2 = new model.PoseDirector("redline");
eq(dir2.update("cruise", 1000), "redline", "director: down candidate armed");
eq(dir2.update("cruise", 1800), "redline", "director: 800ms < 1100ms non-idle down-dwell");
eq(dir2.update("cruise", 2150), "cruise", "director: non-idle down-dwell 1150ms commits");
const sm = new model.SpeedSmoother(300);
sm.update(120, 100);
ok(sm.value > 0 && sm.value < 120, "smoother approaches target");
const v1 = sm.update(120, 100);
ok(v1 > 30 && v1 < 120, "smoother moves monotonically");
eq(sm.update(0, 16), 0, "smoother idle resets to exactly 0");
eq(sm.value, 0, "smoother value zero after idle");
sm.update(50, 100);
sm.update(0, 16);
eq(sm.value, 0, "smoother drops immediately when target disappears");
eq(model.intensityForTps(0), 0, "intensity(0)=0");
near(model.intensityForTps(200), 1, 1e-9, "intensity(200)=1");
near(model.intensityForTps(50), Math.pow(0.25, 0.72), 1e-9, "intensity monotonic mapping");
eq(model.characterDisplayName(packs[0], vendors.VENDORS[4], "zh"), "gpt娘", "display name zh from pack");
eq(model.characterDisplayName(packs[0], vendors.VENDORS[4], "en"), "gpt-chan", "display name en from pack");
eq(model.characterDisplayName(null, vendors.VENDORS[4], "zh"), "GPT", "display name vendor fallback");

// ============ 4) 格式化 / 账号脱敏 / 词典 ============
eq(fmt.formatTps(0), "0", "formatTps(0)");
eq(fmt.formatTps(9.44), "9.4", "formatTps small 1 decimal");
eq(fmt.formatTps(234.1), "234", "formatTps hundreds rounded");
eq(fmt.formatTokens(1284930), "1.28M", "formatTokens millions");
eq(fmt.formatTokens(999), "999", "formatTokens <1000");
eq(fmt.formatMoney(6.42, "CNY"), "¥6.42", "formatMoney CNY");
eq(fmt.formatMoney(0.893, "USD"), "$0.893", "formatMoney USD small");
eq(fmt.formatMoney(12.3, "EUR"), "€12.30", "formatMoney EUR symbol");
eq(fmt.formatMoney(12.3, "AUD"), "12.30 AUD", "formatMoney unknown currency code fallback");
eq(fmt.formatSeconds(612), "0.61s", "formatSeconds <10s 2 decimals");
eq(fmt.formatMs(612), "612ms", "formatMs <1s");
eq(fmt.formatCountdown(3600_000 + 120_000, 0), "1h02m", "formatCountdown hours");
eq(fmt.formatCountdown(4 * 86400_000 + 7 * 3600_000 + 30_000, 0), "4d7h", "formatCountdown days");
eq(fmt.formatCountdown(30_000, 0), "1m", "formatCountdown minimum 1m");
eq(fmt.modelDisplayName("openai/gpt-6.3-astra"), "gpt-6.3-astra", "modelDisplayName strips channel prefix");
eq(fmt.providerLabel("account:zhipu"), "zhipu", "providerLabel strips account:");
eq(fmt.providerLabel("account:bigmodel-individual-coding-plan"), "bigmodel-individ…", "providerLabel strips account: and truncates long provider");
eq(maskAccountText("alice@example.com"), "al…m", "maskAccountText keeps only first2/last1");
eq(maskAccountText("bob"), "•••", "maskAccountText short all masked");
eq(maskAccountText(""), "", "maskAccountText empty");
eq(Object.keys(speedHud).sort().join("|"), Object.keys(speedHudEn).sort().join("|"), "speedHud zh/en dictionary keys identical");

// ============ 5) rig 纯逻辑 ============
const synth = {
  format: "agent-speed-character", version: 1, name: "synth", canvas: [100, 100],
  atlas: { file: "atlas.png", size: [256, 256] },
  params: [
    { id: "A", min: -1, max: 1, default: 0 },
    { id: "T", min: -50, max: 50, default: 0 },
  ],
  bones: [
    { name: "root", parent: null, pivot: [50, 50] },
    { name: "child", parent: "root", pivot: [60, 50] },
  ],
  drivers: [
    { param: "A", bone: "root", channel: "rotate", keys: [[-1, -90], [0, 0], [1, 90]] },
    { param: "T", bone: "child", channel: "x", keys: [[-50, -10], [50, 10]] },
    { param: "T", bone: "child", channel: "scaleX", keys: [[-50, -0.5], [50, 0.5]] },
  ],
  parts: [
    { name: "tri", tag: "tri", order: 0, influences: 1, vertices: [0, 0, 10, 0, 0, 10], uv: [0, 0, 10, 0, 0, 10], triangles: [0, 1, 2], bones: [0, 0, 1], weights: [1, 1, 1] },
  ],
};
const cr = rig.compileRig(synth);
eq(cr.boneCount, 2, "compileRig bone count");
eq(cr.parts.length, 1, "compileRig parts");
const dv = rig.defaultParams(cr);
const w0 = rig.computeWorld(cr, dv);
// root pivot (50,50), rotate 0 → identity; child local: pivot(60,50), scaleX=1, x=0 → identity so both identity at defaults
near(w0[0], 1, 1e-12, "root identity a"); near(w0[4], 0, 1e-12, "root identity tx");
near(w0[6], 1, 1e-12, "child identity a"); near(w0[10], 0, 1e-12, "child identity tx");
rig.setParam(cr, dv, "A", 0.5); // root rotate +45° around (50,50)
rig.setParam(cr, dv, "T", 25); // child x +5, scaleX +0.25
const w1 = rig.computeWorld(cr, dv);
const rad = Math.PI / 4;
near(w1[0], Math.cos(rad), 1e-12, "root rotate cos");
near(w1[1], -Math.sin(rad), 1e-12, "root rotate -sin b");
near(w1[2], Math.sin(rad), 1e-12, "root rotate sin c");
near(w1[3], Math.cos(rad), 1e-12, "root rotate cos d");
near(w1[4], 50 - (Math.cos(rad) * 50 - Math.sin(rad) * 50), 1e-9, "root pivot-preserving tx");
near(w1[5], 50 - (Math.sin(rad) * 50 + Math.cos(rad) * 50), 1e-9, "root pivot-preserving ty");
// child world = parent ∘ local; child local at pivot(60,50): a=1.25,d=1,tx=60-1.25*60+5=-10,ty=0
const ca = 1.25, ctx = -10, cty = 0;
near(w1[6], w1[0] * ca + w1[1] * 0, 1e-12, "child world a = parent ∘ local");
near(w1[10], w1[0] * ctx + w1[1] * cty + w1[4], 1e-9, "child world tx = parent ∘ local");
const sk = rig.skinPart(cr.parts[0], w1);
// vertex 0 (0,0) on root → rotate(0,0): tx,ty = w1[4],w1[5]
near(sk[0], w1[4], 1e-6, "skin root vertex x");
near(sk[1], w1[5], 1e-6, "skin root vertex y");
// vertex 2 (0,10) on child: local = (0*1.25 + (-10), 10) = (-10, 10); then parent
const px = w1[0] * (0 * ca + ctx) + w1[1] * 10 + w1[4];
const py = w1[2] * (0 * ca + ctx) + w1[3] * 10 + w1[5];
near(sk[4], px, 1e-5, "skin child vertex x");
near(sk[5], py, 1e-5, "skin child vertex y");
// flat-outside clamp: rotate param 99 clamps to max 1 → 90°
const dv2 = rig.defaultParams(cr); dv2[1] = 999; rig.clampParams(cr, dv2);
eq(dv2[1], 50, "clampParams clamps to max");
let threw = false;
try { rig.compileRig({ ...synth, version: 2 }); } catch { threw = true; }
ok(threw, "compileRig rejects unsupported version");
threw = false;
try { rig.compileRig({ ...synth, bones: [{ name: "child", parent: "missing", pivot: [0, 0] }] }); } catch { threw = true; }
ok(threw, "compileRig rejects missing parent bone");

// 与上游 Python 参考实现的数值交叉校验（有本机上游源码 + 带 numpy 的 Python 时启用）
const refDir = process.env.SPEED_HUD_UPSTREAM_REF || "";
const pyExe = process.env.SPEED_HUD_PYTHON || "";
const gptRigPath = path.join(charsDir, "gpt", "poses", "redline", "rig.json");
if (refDir && pyExe && fs.existsSync(path.join(refDir, "rig.py")) && fs.existsSync(gptRigPath)) {
  try {
    const raw = JSON.parse(fs.readFileSync(gptRigPath, "utf8"));
    const ours = rig.compileRig(raw);
    const vals = rig.defaultParams(ours);
    for (const [k, v] of Object.entries({ Breath: 0.7, AngleX: 0.15, AngleZ: -0.2, BodySway: 0.22, HairBack1: 0.3, HairLock1: -0.25, Skirt: 0.2, HairBack2: -0.1, HairLock2: 0.12, SkirtHem: 0.15 })) {
      const idx = ours.paramIndex.get(k);
      if (idx !== undefined) vals[idx] = Math.min(ours.params[idx].max, Math.max(ours.params[idx].min, v));
    }
    const world = rig.computeWorld(ours, vals);
    const pythonCode = [
      "import sys, json",
      "sys.path.insert(0, sys.argv[1])",
      "from rig import Rig",
      "doc = json.load(open(sys.argv[2], encoding='utf-8'))",
      "vals = json.loads(sys.argv[3])",
      "r = Rig(doc)",
      "w = r.bone_matrices(vals)",
      "pose = r.pose(vals)",
      "parts = r.parts",
      "names = [p['name'] for p in parts]",
      "out = {'world': w.tolist(), 'names': names, 'first3': [p[:3].tolist() for p in pose], 'sum': [float(p.sum()) for p in pose], 'ops': r.opacities(vals)}",
      "print(json.dumps(out))",
    ].join("\n");
    const valuesObj = {};
    ours.params.forEach((p, i) => { valuesObj[p.id] = vals[i]; });
    const ref = JSON.parse(execFileSync(pyExe, ["-c", pythonCode, refDir, gptRigPath, JSON.stringify(valuesObj)], { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 }));
    let maxWorldDiff = 0;
    const bones = ours.boneCount;
    for (let b = 0; b < bones; b++) {
      const W = ref.world[b];
      const o = b * 6;
      const pairs = [[W[0][0], world[o]], [W[0][1], world[o + 1]], [W[1][0], world[o + 2]], [W[1][1], world[o + 3]], [W[0][2], world[o + 4]], [W[1][2], world[o + 5]]];
      for (const [a, bb] of pairs) maxWorldDiff = Math.max(maxWorldDiff, Math.abs(a - bb));
    }
    ok(maxWorldDiff < 1e-6, `rig world matrices match upstream Python reference (${bones} bones, maxDiff=${maxWorldDiff.toExponential(2)})`);
    let maxSkinDiff = 0;
    const segs = [];
    let cursor = 0;
    for (let pi = 0; pi < ours.parts.length; pi++) {
      const part = ours.parts[pi];
      const sk = rig.skinPart(part, world);
      const refPart = ref.first3[pi];
      for (let v = 0; v < Math.min(3, part.vertexCount); v++) {
        maxSkinDiff = Math.max(maxSkinDiff, Math.abs(sk[v * 2] - refPart[v][0]), Math.abs(sk[v * 2 + 1] - refPart[v][1]));
      }
      const sumOurs = sk.reduce((a, b) => a + b, 0);
      segs.push([sumOurs, ref.sum[pi]]);
      const op = rig.partOpacity(part, vals);
      maxSkinDiff = Math.max(maxSkinDiff, Math.abs(op - ref.ops[pi]) * 1); // 数量级同量，仅检查 ≤1e-6
    }
    // float32 权重（GPU 实际上传精度）与参考 numpy float64 的差异在 1e-4 像素量级，属预期精度差
    ok(maxSkinDiff < 5e-4, `rig skinning / opacity matches upstream Python reference (${ours.parts.length} parts, maxDiff=${maxSkinDiff.toExponential(2)})`);
    let maxSumDiff = 0;
    for (const [a, b] of segs) maxSumDiff = Math.max(maxSumDiff, Math.abs(a - b));
    ok(maxSumDiff < 1e-1, `rig full-mesh vertex sum matches reference (maxDiff=${maxSumDiff.toExponential(2)})`);
  } catch (e) {
    failed++;
    console.log("FAIL upstream reference comparison — " + String(e).slice(0, 400));
  }
} else {
  console.log("SKIP upstream Python reference comparison (set SPEED_HUD_UPSTREAM_REF + SPEED_HUD_PYTHON)");
}


// Reproduce the same movement at different display rates without a browser.
if (fs.existsSync(gptRigPath)) {
  const installed = id => {
    const found = fs.existsSync(path.join(charsDir,id));
    if (!found) console.log("SKIP optional character pack "+id);
    return found;
  };
  const data = (id, f) => JSON.parse(fs.readFileSync(path.join(charsDir,id,f),"utf8"));
  // Compare two meshes at the SAME rest coordinate, even if both layers
  // remain connected through the skirt. A silhouette test misses sliding seams.
  function seamError(r, a, b, world) {
    if (!a || !b) return 0;
    const A=rig.skinPart(a,world), B=rig.skinPart(b,world);
    const u=a.vertices, v=b.vertices, tri=b.triangles;
    let worst=0;
    for(let i=0;i<u.length;i+=2) {
      for(let j=0;j<tri.length;j+=3) {
        const s=2*tri[j], t=2*tri[j+1], k=2*tri[j+2];
        const x=u[i]-v[s], y=u[i+1]-v[s+1];
        const ax=v[t]-v[s], ay=v[t+1]-v[s+1], bx=v[k]-v[s], by=v[k+1]-v[s+1];
        const det=ax*by-ay*bx;
        if(!det) continue;
        const h=(x*by-y*bx)/det, l=(y*ax-x*ay)/det;
        if(h<0 || l<0 || h+l>1) continue;
        const diff=d=>A[i+d]-((1-h-l)*B[s+d]+h*B[t+d]+l*B[k+d]);
        worst=Math.max(worst,Math.hypot(diff(0),diff(1)));
        break;
      }
    }
    return worst;
  }
  let scanned=0, corrected=0, maxBefore=0, maxAfter=0, maxShoe=0, frames=0, maxAnimated=0, shared=0;
  for(const id of fs.readdirSync(charsDir)) {
    const poses=path.join(charsDir,id,"poses");
    if(!fs.existsSync(poses)) continue;
    const profile=data(id,"manifest.json").motion;
    for(const pose of fs.readdirSync(poses)) {
      if(!fs.existsSync(path.join(poses,pose,"rig.json"))) continue;
      const r=rig.compileRig(data(id,"poses/"+pose+"/rig.json"));
      scanned++;
      const part=name=>r.parts.find(p=>p.name===name);
      const shoe=part("footwear"), leg=part("legwear");
      const v=rig.defaultParams(r);
      for(const [key,value] of Object.entries({Hip:.65,BodySway:.12,Skirt:.4,SkirtHem:.38,SkirtFlare:.7})) rig.setParam(r,v,key,value);
      let world=rig.computeWorld(r,v);
      const measure=()=>Math.max(...[shoe,leg].flatMap(p=>["topwear","bottomwear"].map(name=>seamError(r,p,part(name),world))));
      const before=r.bones.some(b=>b.name==="foot") ? measure() : 0;
      const binding=stabilizeLegSeams(r);
      const fixed=binding==="independent";
      if(binding==="shared") shared++;
      if(before>3) ok(fixed,id+" "+pose+" severe clothing slide is covered");
      if(fixed) {
        corrected++;
        maxBefore=Math.max(maxBefore,before);
        const after=measure();
        if(after>1 || (id==="gpt" && pose==="boost")) console.log("seam",id,pose,before,after);
        maxAfter=Math.max(maxAfter,after);
      }
      const slide=Math.max(seamError(r,shoe,leg,world),seamError(r,leg,shoe,world));
      if(slide>2) console.log("ankle",id,pose,slide);
      maxShoe=Math.max(maxShoe,slide);
      const motion=new CharacterMotion(profile);
      for(let f=1;f<=30;f++) {
        motion.update(r,v,pose,pose==="sleepy"?0:1,.1);
        if(f%3) continue;
        const sample=v.slice();
        if(f<=9 && !profile?.seated) applyTurn(r,sample,f/15);
        world=rig.computeWorld(r,sample);
        const error=Math.max(seamError(r,shoe,leg,world),seamError(r,leg,shoe,world),fixed?measure():0);
        maxAnimated=Math.max(maxAnimated,error);
        if(error>2) console.log("dynamic seam",id,pose,f,error);
        frames++;
      }
    }
  }
  console.log("ankle audit",{scanned,corrected,shared,maxBefore,maxAfter,maxShoe,frames,maxAnimated});
  ok(maxAnimated<2, "animated ankle seams stay within two source pixels");
  ok(maxAfter<1, "independent leg layers stay aligned with overlapping clothing");
  ok(maxShoe<2, "shoe and leg layers stay aligned");
  function play(id, pose, hz, profile, seconds=6) {
    const r=rig.compileRig(data(id,"poses/"+pose+"/rig.json"));
    stabilizeLegSeams(r);
    const v=rig.defaultParams(r);
    const motion=new CharacterMotion(profile);
    const read=k=>v[r.paramIndex.get(k)] ?? 0;
    const trace=[];
    let top=Infinity, bottom=-Infinity;
    for (let f=1;f<=seconds*hz;f++) {
      motion.update(r,v,pose,pose==="sleepy"?0:pose==="redline"?1:.65,1/hz);
      const world=rig.computeWorld(r,v);
      if (!world.every(Number.isFinite)) throw new Error("non-finite skeleton "+id);
      if (f%(hz/30)===0) {
        trace.push([read("Hip"),read("BodyAngleZ"),read("HairBack2"),read("SkirtHem"),read("PosY")]);
        for (const part of r.parts) {
          if (rig.partOpacity(part,v)<.02) continue;
          const vertices=rig.skinPart(part,world);
          for (let i=1;i<vertices.length;i+=2) {
            top=Math.min(top,vertices[i]);
            bottom=Math.max(bottom,vertices[i]);
          }
        }
      }
    }
    const span=index=>Math.max(...trace.map(row=>row[index]))-Math.min(...trace.map(row=>row[index]));
    console.log(id, pose, hz, "mesh vertical limits", Math.round(top), Math.round(bottom), r.canvasH, "hip/hair/skirt ranges", ...[0,2,3].map(i=>span(i).toFixed(2)));
    ok(top > -.07*r.canvasH && bottom < 1.07*r.canvasH, id+" "+pose+" stays within overscan");
    return {trace,span};
  }
  for (const id of ["gpt","deepseek"].filter(installed)) {
    const r=rig.compileRig(data(id,"poses/boost/rig.json"));
    ok(canTurn(r),id+" has a driven spin bone");
    const widthAt=t=>{
      const v=rig.defaultParams(r);
      applyTurn(r,v,t);
      const world=rig.computeWorld(r,v);
      let left=Infinity,right=-Infinity;
      for (const part of r.parts) {
        if (rig.partOpacity(part,v)<.02) continue;
        const vertices=rig.skinPart(part,world);
        for (let i=0;i<vertices.length;i+=2) {
          left=Math.min(left,vertices[i]);
          right=Math.max(right,vertices[i]);
        }
      }
      return right-left;
    };
    const normal=widthAt(0);
    const edge=widthAt(.2);
    ok(edge>normal*.05 && edge<normal*.13,id+" remains visible at narrowest frame");
    near(widthAt(.19999),edge,normal*.002,id+" continuous width through swap");
    near(widthAt(.7),normal,.001,id+" neutral after landing");
  }
  const gpt=data("gpt","manifest.json").motion;
  const a=play("gpt","overdrive",60,gpt);
  const b=play("gpt","overdrive",30,gpt);
  ok(a.trace.every((row,i)=>row.every((v,j)=>Math.abs(v-b.trace[i][j])<1e-6)), "motion agrees at 30 and 60 fps");
  ok(a.span(0)>.65 && a.span(2)>.1 && a.span(3)>.05, "hips and trailing joints move");
  ok(a.trace.reduce((sum,[hip,chest])=>sum+hip*chest,0)<0, "shoulder and pelvis counter-rotate");
  const sleep=play("gpt","sleepy",30,gpt);
  ok(sleep.span(0)===0 && sleep.span(4)===0,"resting character stays grounded");
  if (installed("wenxin")) {
    const seated=play("wenxin","boost",30,data("wenxin","manifest.json").motion);
    ok(seated.span(0)===0 && seated.span(4)===0,"seated pack has no hip travel or bounce");
  }
  for(const id of ["gpt","deepseek","seed","gemini","claude"].filter(installed)) {
    const profile=data(id,"manifest.json").motion;
    const active=play(id,"redline",30,profile);
    ok(active.span(0)>.2,"high speed has lateral movement: "+id);
  }
}

console.log(`\nspeed-hud logic tests: ${passed} passed, ${failed} failed`);
fs.rmSync(TMP, { recursive: true, force: true });
process.exit(failed ? 1 : 0);
