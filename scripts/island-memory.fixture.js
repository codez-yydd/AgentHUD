// Bundled by verify-island-memory.mjs and run in an isolated Chromium profile.
import { mockIPC, mockWindows } from "@tauri-apps/api/mocks";
import { emit } from "@tauri-apps/api/event";
import * as fixtures from "../src/island/mock";
const calls = {};
const images = new Set();
const original = URL.createObjectURL.bind(URL);
const revoke = URL.revokeObjectURL.bind(URL);
URL.createObjectURL = (b) => { const url = original(b); images.add(url); return url };
URL.revokeObjectURL = (url) => { images.delete(url); revoke(url) };
const config = {...fixtures.mockConfig, lastTab: "clip", mediaAutoShow: false, mediaLyrics: false,
  theme: "dark", excludeFromCapture: false, transparency: 0, blurFps: 8};
const canvas = document.createElement("canvas");
canvas.width = canvas.height = 8;
const jpeg = Uint8Array.from(atob(canvas.toDataURL("image/jpeg").split(",")[1]), c => c.charCodeAt(0));
const backdropRevisions = new Set();
let backdrop = 1;
const media = {...fixtures.mockMedia, playing:false, cover:"", coverId:1};
let list = [
  {id:1, kind:"image", time:Date.now(), preview:"image", width:100, height:80, pinned:false},
  {id:2, kind:"text", time:Date.now(), preview:"preview", pinned:false},
];
const png = Uint8Array.from(atob("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII="), c=>c.charCodeAt(0));
const pause = ms => new Promise(resolve=>setTimeout(resolve,ms));
const assert = (condition, msg) => { if (!condition) throw Error(msg) };
const report = (value) => {document.querySelector("#report").textContent=JSON.stringify(value)};
const stats = () => ({heap:performance.memory?.usedJSHeapSize,nodes:document.querySelectorAll("*").length,urls:images.size});
mockWindows("island");
mockIPC(async (cmd,args) => {
  calls[cmd]=(calls[cmd]||0)+1;
  switch(cmd) {
    case "island_state": return {config,enabled:true,expanded:false};
    case "island_config": return config;
    case "island_system": return fixtures.mockSystem;
    case "island_quota_snapshot": return fixtures.mockUsage;
    case "island_notify": return {items:[],unread:0};
    case "island_backdrop": {
      if (args.knownRevision === backdrop) return null;
      if (backdrop === 3) return {revision: backdrop, aligned: false, luminance: 0.7};
      const packet = new Uint8Array(4 + jpeg.length);
      new DataView(packet.buffer).setUint32(0, backdrop, true);
      packet.set(jpeg, 4);
      backdropRevisions.add(backdrop);
      return packet.buffer;
    }
    case "island_media": return media;
    case "island_media_cover":
      if(args.id===2) await pause(250);
      return png.slice().buffer;
    case "island_clipboard": return list.slice();
    case "island_clipboard_limit": return 10;
    case "island_clipboard_thumbnail": return png.slice().buffer;
    case "island_clipboard_search": return args.keyword==="needle"?[2]:[];
    case "island_clipboard_ocr": return {ok:true,text:"recognized"};
    case "island_clipboard_pin":
      list = list.map(item => item.id === args.id ? {...item, pinned: args.pinned} : item);
      return;
    case "island_clipboard_clear":
      list = list.filter(item => item.pinned);
      return;
    case "island_clipboard_delete":
      list = list.filter(item => item.id !== args.id);
      return;
    case "island_model_usage": return fixtures.mockModelUsage("today");
    case "live_captions": return [];
    default: return null;
  }
},{shouldMockEvents:true});
const state = expanded=>emit("zbar://island-state",{expanded});
const progress = (coverId,position)=>emit("zbar://island-media",{...media,coverId,position});
const find = selector => document.querySelector(selector);
async function run() {
  await import("../src/island-main");
  await pause(1000);
  assert(find(".island-root.is-collapsed"),"boot");
  assert(!find(".island-panel"), "cold start mounted hidden panel");
  const cold = stats();
  await emit("zbar://island-clipboard",null);
  await pause(150);
  assert(!calls.island_clipboard && !calls.island_clipboard_thumbnail,"closed clipboard fetched history");
  await state(true);
  await pause(900);
  assert(find(".clip-thumb img")?.naturalWidth===1, "thumbnail");
  find(".clip-item.image").click();
  find(".clip-action[title='识别文字并复制']").click();
  await pause(200);
  assert(calls.island_clipboard_copy===1 && calls.island_clipboard_ocr===1 && calls.shot_copy_text===1,"copy / OCR");
  const field=find(".clip-search input");
  Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,"value").set.call(field,"needle");
  field.dispatchEvent(new Event("input",{bubbles:true}));
  await pause(350);
  assert(find(".clip-item.text") && !find(".clip-item.image"),"full text search");
  find(".clip-search-clear").click();
  await pause(500);
  await state(false);
  await pause(800);
  const before=stats();
  assert(before.urls===1,"thumbnail not released");
  await progress(2,1);
  await pause(30);
  await progress(3,2);
  await pause(500);
  assert(images.size===1 && calls.island_media_cover===3, "late cover");
  const samples=[];
  for(let i=0;i<TEST_TICKS;i++){
    await progress(3,3+i);
    if(i%20===0) await emit("zbar://island-clipboard",null);
    await pause(1500);
    if((i+1)%2400===0) samples.push(stats());
  }
  assert(calls.island_media_cover===3 && images.size===1,"progress refetched artwork");
  assert(calls.island_clipboard===1,"hidden history reload");
  if(TEST_SOAK) assert(!find(".island-panel"),"idle panel still mounted");
  await state(true);
  await pause(850);
  assert(find(".clip-thumb img") && calls.island_clipboard===2,"reopen");
  await progress(undefined,0);
  await pause(300);
  assert(images.size===1,"cover not released");
  const after = stats();
  find(".clip-item.image [aria-label='钉住']").click();
  await pause(200);
  assert(find(".clip-item.image.pinned"), "pin");
  find(".clipboard-page .mini-text-btn").click();
  await pause(200);
  assert(find(".clip-item.image.pinned") && !find(".clip-item.text"), "clear unpinned");
  find(".clip-item.image .danger").click();
  await pause(200);
  assert(!find(".clip-item") && !images.size, "delete / release thumbnail");
  if (navigator.userAgent.includes("Windows")) {
    await emit("zbar://island-config",{...config, excludeFromCapture:true, theme:"auto"});
    await pause(650);
    assert(images.size === 1 && backdropRevisions.has(1), "first glass frame");
    backdrop = 2;
    await pause(650);
    assert(images.size === 1 && backdropRevisions.has(2), "glass frame replacement");
    backdrop = 3;
    await pause(650);
    assert(!images.size, "neighbor should release glass image");
    backdrop = 4;
    await pause(650);
    await emit("zbar://island-config",config);
    await pause(200);
    assert(!images.size && backdropRevisions.has(4), "glass shutdown");
  }
  report({ok:true,ticks:TEST_TICKS,cold,before,samples,after,covers:calls.island_media_cover,frames:backdropRevisions.size});
}
run().catch(e=>report({ok:false,error:String(e),calls,stats:stats(),root:find("#root")?.innerText.slice(0,160)}));
