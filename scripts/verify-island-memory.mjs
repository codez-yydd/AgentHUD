// Run with node scripts/verify-island-memory.mjs [--soak | --dashboard | --panel]. Uses synthetic data.
import { buildSync } from "esbuild";
import { mkdtempSync, writeFileSync, existsSync, realpathSync, rmSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join, dirname, basename } from "node:path";
import { pathToFileURL } from "node:url";

const browser = process.env.AGENTHUD_BROWSER || [
  "C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe",
  "C:/Program Files/Google/Chrome/Application/chrome.exe",
  "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
  "/usr/bin/chromium", "/usr/bin/google-chrome",
].find(existsSync);
if (!browser) throw new Error("Set AGENTHUD_BROWSER to a Chromium executable");
const surface = process.argv.includes("--dashboard") ? "dashboard"
  : process.argv.includes("--panel") ? "panel" : "island";
const soak = surface === "island" && process.argv.includes("--soak");
const ticks = soak ? 19200 : 10;
const bundle = buildSync({
  entryPoints: [surface === "island" ? "scripts/island-memory.fixture.js" : "scripts/window-memory.fixture.js"],
  conditions: ["style"],
  bundle:true,write:false,format:"iife",minify:true,outdir:"out",jsx:"automatic",
  define:{TEST_SURFACE:JSON.stringify(surface),TEST_TICKS:String(ticks),TEST_SOAK:String(soak),"process.env.NODE_ENV":'"production"',"import.meta.env.DEV":"false"},
  loader:{".png":"dataurl",".svg":"dataurl",".woff2":"dataurl",".webp":"dataurl"},
});
const js = bundle.outputFiles.find(f=>f.path.endsWith(".js")).text;
const css = bundle.outputFiles.find(f=>f.path.endsWith(".css")).text;
const parent = realpathSync(tmpdir());
const dir = mkdtempSync(join(parent, "agenthud-perf-"));
const file=join(dir,"test.html");
try {
  writeFileSync(file,'<!doctype html><meta charset="utf-8"><style>'+css+'</style><div id="root"></div><pre id="report"></pre><script>'+js.replaceAll('</script','<\\/script')+'</script>');
  const result=spawnSync(browser,["--headless","--no-first-run","--disable-background-networking","--dump-dom",
    "--user-data-dir="+join(dir,"profile"),"--enable-precise-memory-info","--window-size=900,800",
    "--virtual-time-budget="+(surface === "dashboard" ? 110000
      : surface === "panel" ? 350000 : 1500*ticks+12000),pathToFileURL(file).href],
    {windowsHide:true,encoding:"utf8",maxBuffer:16*1024*1024,timeout:soak?600000:60000});
  const report=result.stdout?.match(/<pre id="report">([\s\S]*?)<\/pre>/)?.[1];
  if(!report) throw Error(String(result.error || result.stderr?.slice(-450) || "No result"));
  console.log(report);
  if(!JSON.parse(report).ok) process.exitCode=1;
} finally {
  const target = realpathSync(dir);
  if (dirname(target) !== parent || basename(target) !== basename(dir)) throw Error("Unexpected test path");
  rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
}
