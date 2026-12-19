#!/usr/bin/env node
/**
 * 速度悬浮窗浏览器验证静态服务（仅开发/截图用，不参与打包、不写入用户数据）：
 * - 静态托管 dist/（已构建的 speed-hud.html 等）；
 * - `/__characters/*` 只读映射本机 `~/.agenthud/characters`
 *   （可用 AGENTHUD_CHARACTERS 覆盖），供浏览器预览模式真实加载本地角色包；
 * - 不提供任何写接口，不修改 Agent Speed 目录内任何文件。
 *
 * 用法：node scripts/speed-hud-preview-server.mjs [port]
 */
import http from "node:http";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, "..");
const DIST = path.join(ROOT, "dist");
const PORT = Number(process.argv[2] || process.env.SPEED_HUD_PREVIEW_PORT || 4179);
const CHARS_DIR = process.env.AGENTHUD_CHARACTERS || path.join(os.homedir(), ".agenthud", "characters");

const MIME = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".gif": "image/gif",
  ".svg": "image/svg+xml",
  ".ico": "image/x-icon",
  ".woff": "font/woff",
  ".woff2": "font/woff2",
  ".ttf": "font/ttf",
  ".wasm": "application/wasm",
  ".txt": "text/plain; charset=utf-8",
  ".map": "application/json",
};

const PACK_RE = /^[a-z0-9-]{1,64}$/;
const POSE_RE = /^[a-z0-9-]{1,32}$/;
const BANDS = ["idle", "cruise", "boost", "overdrive", "redline"];

function readPacksIndex() {
  const out = [];
  let dirs = [];
  try {
    dirs = fs.readdirSync(CHARS_DIR, { withFileTypes: true }).filter((d) => d.isDirectory()).map((d) => d.name);
  } catch {
    return out;
  }
  for (const dir of dirs.sort()) {
    try {
      const base = path.join(CHARS_DIR, dir);
      const m = JSON.parse(fs.readFileSync(path.join(base, "manifest.json"), "utf8"));
      if (m.format !== "agent-speed-character-pack" || m.version !== 1) continue;
      if (!PACK_RE.test(String(m.id || ""))) continue;
      const posesSet = new Set();
      for (const [key, rel] of Object.entries(m.poses || {})) {
        if (!POSE_RE.test(key) || typeof rel !== "string" || rel.includes("..") || path.isAbsolute(rel)) continue;
        const poseDir = path.resolve(base, rel);
        if (!poseDir.startsWith(path.resolve(base) + path.sep)) continue;
        if (fs.existsSync(path.join(poseDir, "rig.json")) && fs.existsSync(path.join(poseDir, "atlas.png"))) posesSet.add(key);
      }
      if (!posesSet.has("idle")) continue;
      const poses = [
        ...BANDS.filter((b) => posesSet.has(b)),
        ...[...posesSet].filter((k) => !BANDS.includes(k)).sort(),
      ];
      out.push({
        id: m.id,
        dir: base,
        origin: "agent-speed",
        name: m.name || {},
        vendors: Array.isArray(m.vendors) ? m.vendors : [],
        accent: /^#[0-9a-fA-F]{6}$/.test(m.accent || "") ? m.accent : "#7c8cff",
        motion: m.motion ?? null,
        artist: m.artist ?? null,
        license: m.license ?? null,
        packVersion: Number(m.packVersion) || 1,
        poses,
        states: Object.keys(m.states || {}).sort(),
        previewPath: null,
      });
    } catch {
      /* 跳过损坏包 */
    }
  }
  return out;
}

function sendFile(res, filePath) {
  const ext = path.extname(filePath).toLowerCase();
  res.writeHead(200, {
    "Content-Type": MIME[ext] || "application/octet-stream",
    "Cache-Control": "no-store",
    "Access-Control-Allow-Origin": "*",
  });
  fs.createReadStream(filePath).pipe(res);
}

const server = http.createServer((req, res) => {
  try {
    const url = new URL(req.url || "/", "http://127.0.0.1");
    const p = decodeURIComponent(url.pathname);
    if (req.method !== "GET" && req.method !== "HEAD") {
      res.writeHead(405).end("method not allowed");
      return;
    }
    if (p === "/__health") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ ok: true, charactersDir: CHARS_DIR, packs: readPacksIndex().length }));
      return;
    }
    if (p === "/__characters/index.json") {
      res.writeHead(200, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" });
      res.end(JSON.stringify(readPacksIndex()));
      return;
    }
    const cm = p.match(/^\/__characters\/([^/]+)\/poses\/([^/]+)\/(rig\.json|atlas\.png)$/);
    if (cm) {
      const [, pack, pose, file] = cm;
      if (!PACK_RE.test(pack) || !POSE_RE.test(pose)) {
        res.writeHead(400).end("bad name");
        return;
      }
      const idx = readPacksIndex().find((x) => x.id === pack);
      if (!idx) {
        res.writeHead(404).end("pack not found");
        return;
      }
      // 重新从 manifest 解析该 pose 的真实相对目录（防止目录名 ≠ key）
      const m = JSON.parse(fs.readFileSync(path.join(idx.dir, "manifest.json"), "utf8"));
      const rel = m.poses?.[pose] ?? m.states?.[pose];
      if (typeof rel !== "string" || rel.includes("..") || path.isAbsolute(rel)) {
        res.writeHead(404).end("pose not found");
        return;
      }
      const base = fs.realpathSync(idx.dir);
      const poseDir = fs.realpathSync(path.resolve(idx.dir, rel));
      if (!poseDir.startsWith(base + path.sep)) {
        res.writeHead(403).end("outside pack");
        return;
      }
      const target = path.join(poseDir, file);
      if (!fs.existsSync(target)) {
        res.writeHead(404).end("file not found");
        return;
      }
      sendFile(res, target);
      return;
    }
    // 静态 dist：禁止路径穿越
    const rel = p === "/" ? "/speed-hud.html" : p;
    const target = path.resolve(DIST, "." + rel);
    if (!target.startsWith(DIST + path.sep) || !fs.existsSync(target) || !fs.statSync(target).isFile()) {
      res.writeHead(404).end("not found");
      return;
    }
    sendFile(res, target);
  } catch (e) {
    res.writeHead(500).end(String(e));
  }
});

server.listen(PORT, "127.0.0.1", () => {
  console.log(`[speed-hud-preview] http://127.0.0.1:${PORT}/speed-hud.html  chars=${CHARS_DIR} packs=${readPacksIndex().length}`);
});
