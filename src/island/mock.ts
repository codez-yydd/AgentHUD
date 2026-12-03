/** 浏览器预览用的假数据（无 Tauri 环境下 island.html 仍可完整渲染/截图） */

import type { DeviceInfo, RequestLogRow } from "../types";
import type {
  ClipItem,
  HudBarAgent,
  HudBarUsage,
  IslandConfig,
  LauncherProject,
  MediaState,
  MeetingAudioDevice,
  MeetingItem,
  ModelUsageOverview,
  NotifyState,
  Snippet,
  StockMinute,
  StocksState,
  SystemState,
  WeatherCityState,
  WeatherDay,
  WeatherHour,
  WeatherState,
} from "./types";

const now = Date.now();
const HOUR = 3_600_000;

function isoLocal(d: Date): string {
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(
    d.getHours()
  )}:00`;
}

const weatherCodes = [
  { code: 2, icon: "partly", desc: "多云" },
  { code: 1, icon: "sun", desc: "晴" },
  { code: 3, icon: "cloudy", desc: "阴" },
  { code: 61, icon: "rain", desc: "小雨" },
  { code: 0, icon: "sun", desc: "晴" },
];

const mockWeatherHourly: WeatherHour[] = Array.from({ length: 12 }, (_, i) => {
  const d = new Date(now + i * HOUR);
  const w = weatherCodes[(i + 2) % weatherCodes.length];
  return {
    time: isoLocal(d),
    label: `${String(d.getHours()).padStart(2, "0")}:00`,
    temp: Math.round(22 + Math.sin(i / 2.2) * 4 + (i > 7 ? -2 : 0)),
    code: w.code,
    icon: w.icon,
    desc: w.desc,
    precip: i % 4 === 3 ? 35 : i % 3 === 0 ? 10 : 0,
  };
});

const mockWeatherDaily: WeatherDay[] = Array.from({ length: 6 }, (_, i) => {
  const d = new Date(now + i * 86_400_000);
  const w = weatherCodes[(i + 1) % weatherCodes.length];
  const names = ["周日", "周一", "周二", "周三", "周四", "周五", "周六"];
  return {
    date: d.toISOString().slice(0, 10),
    weekday: i === 0 ? "今天" : names[d.getDay()],
    code: w.code,
    icon: w.icon,
    desc: w.desc,
    max: [25, 24, 22, 20, 23, 26][i],
    min: [17, 16, 15, 14, 16, 18][i],
  };
});

/** 预览用的城市详情：缺省字段取与主城市一致的晴天。 */
function mockCityState(
  overrides: Partial<WeatherCityState> & Pick<WeatherCityState, "name" | "label">
): WeatherCityState {
  return {
    lat: null,
    lon: null,
    isMain: false,
    isIp: false,
    isUser: false,
    ok: true,
    error: "",
    updatedAt: now,
    temp: 23,
    feelsLike: 24,
    humidity: 61,
    wind: 12,
    code: 2,
    desc: "多云",
    icon: "partly",
    isDay: true,
    sunrise: "06:18",
    sunset: "17:02",
    hourly: mockWeatherHourly,
    daily: mockWeatherDaily,
    ...overrides,
  };
}

/** 浏览器预览：主城市「西安」来自 IP，另有两个自定义城市（多城市列表样式）。 */
export const mockWeather: WeatherState = {
  ok: true,
  error: "",
  city: "陕西 · 西安",
  updatedAt: now,
  temp: 18,
  feelsLike: 18,
  humidity: 52,
  wind: 9,
  code: 1,
  desc: "晴",
  icon: "sun",
  isDay: true,
  sunrise: "06:42",
  sunset: "17:38",
  hourly: mockWeatherHourly,
  daily: mockWeatherDaily,
  cities: [
    mockCityState({
      name: "西安",
      label: "陕西 · 西安",
      lat: 34.34,
      lon: 108.94,
      isMain: true,
      isIp: true,
      temp: 18,
      feelsLike: 18,
      humidity: 52,
      wind: 9,
      code: 1,
      desc: "晴",
      icon: "sun",
      sunrise: "06:42",
      sunset: "17:38",
    }),
    mockCityState({
      name: "上海",
      label: "上海",
      lat: 31.23,
      lon: 121.47,
      isUser: true,
      temp: 23,
      feelsLike: 24,
      humidity: 61,
      wind: 12,
      code: 2,
      desc: "多云",
      icon: "partly",
    }),
    mockCityState({
      name: "杭州",
      label: "杭州",
      lat: 30.27,
      lon: 120.15,
      isUser: true,
      temp: 21,
      feelsLike: 22,
      humidity: 66,
      wind: 8,
      code: 3,
      desc: "阴",
      icon: "cloudy",
    }),
  ],
  mainIndex: 0,
  ipIndex: null,
  followsIp: true,
  units: "metric",
};

export const mockAgents: HudBarAgent[] = [
  {
    id: "zai:work",
    source: "zai",
    account: "工作号",
    plan: "MAX",
    quotas: [
      { key: "hour5", labelZh: "5h", labelEn: "5h", usedPct: 4, resetAt: now + 3.1 * HOUR },
      { key: "weekly", labelZh: "每周", labelEn: "wk", usedPct: 18, resetAt: now + 6 * 86_400_000 },
    ],
  },
  {
    id: "zai:personal",
    source: "zai",
    account: "个人号",
    plan: "Pro",
    quotas: [
      { key: "hour5", labelZh: "5h", labelEn: "5h", usedPct: 38, resetAt: now + 2.8 * HOUR },
      { key: "weekly", labelZh: "每周", labelEn: "wk", usedPct: 51, resetAt: now + 5 * 86_400_000 },
    ],
  },
  {
    id: "codex",
    source: "codex",
    plan: "plus",
    quotas: [
      { key: "hour5", labelZh: "5h", labelEn: "5h", usedPct: 35, resetAt: now + 2.4 * HOUR },
      { key: "weekly", labelZh: "每周", labelEn: "wk", usedPct: 42, resetAt: now + 4.2 * 86_400_000 },
    ],
  },
  {
    id: "dsh",
    source: "dsh",
    quotas: [],
    balance: { amount: 23.5, currency: "¥", granted: 5, toppedUp: 18.5 },
  },
  {
    id: "opencodego:main",
    source: "opencodego",
    account: "主账号",
    plan: "Go",
    quotas: [
      { key: "hour5", labelZh: "5h", labelEn: "5h", usedPct: 72, resetAt: now + 3.7 * HOUR },
      { key: "weekly", labelZh: "每周", labelEn: "wk", usedPct: 36, resetAt: now + 3.2 * 86_400_000 },
      { key: "monthly", labelZh: "每月", labelEn: "mo", usedPct: 28, resetAt: now + 18 * 86_400_000 },
    ],
  },
  {
    id: "opencodego:backup",
    source: "opencodego",
    account: "备用 Key",
    plan: "Go",
    quotas: [
      { key: "hour5", labelZh: "5h", labelEn: "5h", usedPct: 12, resetAt: now + 4.1 * HOUR },
      { key: "weekly", labelZh: "每周", labelEn: "wk", usedPct: 8, resetAt: now + 6.7 * 86_400_000 },
    ],
  },
];

export const mockUsage: HudBarUsage = { ts: now, agents: mockAgents };

export const mockStocks: StocksState = {
  ok: true,
  error: "",
  updatedAt: now,
  quotes: [
    {
      code: "sh000001",
      name: "上证指数",
      price: 3386.24,
      prevClose: 3352.11,
      open: 3355.2,
      chg: 34.13,
      pct: 1.02,
      high: 3390.1,
      low: 3348.5,
      time: "20261110150000",
      market: "sh",
      status: "已收盘",
    },
    {
      code: "sz399001",
      name: "深证成指",
      price: 10820.42,
      prevClose: 10891.2,
      open: 10885.1,
      chg: -70.78,
      pct: -0.65,
      high: 10902.3,
      low: 10780.2,
      time: "20261110150000",
      market: "sz",
      status: "已收盘",
    },
    {
      code: "hk00700",
      name: "腾讯控股",
      price: 468.2,
      prevClose: 461.4,
      open: 462,
      chg: 6.8,
      pct: 1.47,
      high: 471.8,
      low: 460.2,
      time: "20261110160000",
      market: "hk",
      status: "已收盘",
    },
    {
      code: "usAAPL",
      name: "苹果",
      price: 228.42,
      prevClose: 226.1,
      open: 226.8,
      chg: 2.32,
      pct: 1.03,
      high: 229.1,
      low: 225.9,
      time: "20261110040000",
      market: "us",
      status: "已收盘",
    },
    {
      code: "usNVDA",
      name: "英伟达",
      price: 196.74,
      prevClose: 201.2,
      open: 200.8,
      chg: -4.46,
      pct: -2.22,
      high: 202.4,
      low: 195.8,
      time: "20261110040000",
      market: "us",
      status: "已收盘",
    },
  ],
};

export const mockMedia: MediaState = {
  hasSession: true,
  canToggle: true,
  appId: "Spotify.exe",
  appName: "Spotify",
  title: "Sample Song",
  artist: "Sample Artist",
  album: "Ambient Works",
  playing: true,
  position: 82,
  duration: 213,
  canPrev: true,
  canNext: true,
  cover: "",
  source: "mock",
};

export const mockSystem: SystemState = {
  volume: 0.62,
  muted: false,
  brightness: 80,
  brightnessSupported: true,
  wifi: true,
  wifiAvailable: true,
  bluetooth: false,
  bluetoothAvailable: true,
  error: "",
  updatedAt: now,
};

export const mockClipboard: ClipItem[] = [

  {
    id: 1,
    kind: "text",
    text: "pnpm tauri dev -- --features island",
    preview: "pnpm tauri dev -- --features island",
    image: "",
    time: now - 120_000,
    width: 0,
    height: 0,
    pinned: false,
  },
  {
    id: 2,
    kind: "text",
    text: "https://example.com/agenthud",
    preview: "https://example.com/agenthud",
    image: "",
    time: now - 540_000,
    width: 0,
    height: 0,
    pinned: false,
  },
  {
    id: 3,
    kind: "text",
    text: "Agent 额度与天气直接放在岛里，默认不要宠物表情。",
    preview: "Agent 额度与天气直接放在岛里，默认不要宠物表情。",
    image: "",
    time: now - 1_800_000,
    width: 0,
    height: 0,
    pinned: false,
  },
];

export const mockNotify: NotifyState = {
  unread: 4,
  items: [
    {
      id: 6,
      kind: "dsh",
      name: "DeepSeek",
      sender: "整理项目周报",
      body: "已将本周的进展按项目整理。",
      time: now - 100_000,
      read: false,
      exe: "",
    },
    {
      id: 5,
      kind: "mail",
      name: "邮件",
      sender: "accounts@example.com",
      body: "登录验证码",
      code: "246810",
      time: now - 160_000,
      read: false,
      exe: "",
    },
    {
      id: 4,
      kind: "wechat",
      name: "微信",
      sender: "产品群",
      body: "",
      time: now - 300_000,
      read: false,
      exe: "weixin.exe",
    },
    {
      id: 3,
      kind: "mail",
      name: "邮件",
      sender: "GitHub",
      body: "[AgentHUD] New issue #128: HUD island request",
      time: now - 1_200_000,
      read: false,
      exe: "olk.exe",
    },
    {
      id: 2,
      kind: "feishu",
      name: "飞书",
      sender: "Release Bot",
      body: "v1.8.1 已发布到 Windows / macOS",
      time: now - 3_600_000,
      read: true,
      exe: "feishu.exe",
    },
    {
      id: 1,
      kind: "qq",
      name: "QQ",
      sender: "文件传输助手",
      body: "",
      time: now - 7_200_000,
      read: true,
      exe: "qq.exe",
    },
  ],
};

export const MOCK_SETTINGS_STORE_KEY = "agenthud.mock.islandSettings.v1";

export const mockConfig: IslandConfig = {
  enabled: true,
  transparency: 0,
  fontSize: 13,
  expandMode: "hover",
  keepOnTop: true,
  // 收起态空闲呼吸动画默认开启（与 Rust 侧 IslandConfig 默认一致）
  breathEnabled: true,
  // P0 新增字段的浏览器预览默认值（与 Rust 侧默认一致）
  theme: "dark",
  hoverExpand: true,
  hoverExpandMs: 120,
  collapseDelayMs: 320,
  compactView: "rings",
  quotaDisplay: "percent",
  quotaRingStyle: "period",
  autoCycleSec: 30,
  passthrough: false,
  lastTab: null,
  blurFps: 8,
  fontFamily: "",
  // 媒体 / 「打开应用」接线（与 Rust 侧默认一致）
  mediaAutoShow: true,
  mediaLyrics: true,
  mediaNeteaseLog: true,
  mediaPlaybackLogs: [],
  mediaLyricsSources: "netease,lrclib,custom",
  mediaLyricsCustomUrl: "",
  mediaPriority: ["cloudmusic", "bilibili", "chrome", "zen", "msedge", "firefox"],
  notifyOpen: {},
  defaultTab: "home",
  replaceLegacyBar: true,
  // 未绑定主城市 = 跟随 IP（与 Rust 默认一致）；浏览器预览的多城市数据在
  // mockWeather 里，主城市「西安」由 IP 定位得到。
  weatherCity: "",
  weatherLabel: "",
  weatherLat: null,
  weatherLon: null,
  weatherCities: [],
  edge: "top",
  posFrac: 0.5,
  agentOrder: [],
  stocks: mockStocks.quotes.map((q) => q.code),
  stockIntervalSec: 5,
  stockAlertPct: 3,
  hotkeyToggle: "Ctrl+Alt+Shift+I",
  hideFullscreen: false,
  hiddenTabs: [],
  notifyModules: ["qq", "wechat", "mail"],
  notifyBodyPreview: ["feishu", "dingtalk"],
  launcher: [
    { name: "资源管理器", path: "explorer.exe", icon: "folder" },
    { name: "浏览器", path: "https://www.bing.com", icon: "browser" },
    { name: "设置", path: "ms-settings:", icon: "settings" },
    { name: "任务管理器", path: "taskmgr.exe", icon: "task" },
    { name: "记事本", path: "notepad.exe", icon: "note" },
  ],
};

/** 预览用剪贴板：带一条图片条目（图片懒生成，避免模块初始化顺序问题） */
export function mockClipboardWithImage(): ClipItem[] {
  return [
    {
      id: 4,
      kind: "image",
      text: "",
      preview: "图片 1280×800",
      image: mockToolboxImagePreview(),
      time: now - 300_000,
      width: 1280,
      height: 800,
      pinned: true,
    },
    ...mockClipboard,
  ];
}

export const mockMinute: StockMinute = {
  code: "sh000001",
  prevClose: 3352.11,
  times: Array.from({ length: 120 }, (_, i) => {
    const minute = 9 * 60 + 30 + i;
    return `${Math.floor(minute / 60)}${String(minute % 60).padStart(2, "0")}`.padStart(4, "0");
  }),
  points: Array.from({ length: 120 }, (_, i) => {
    const base = 3352.11 + Math.sin(i / 9) * 10 + i * 0.28;
    return Number(base.toFixed(2));
  }),
};

// ===== 工具箱预览数据（浏览器预览没有 Rust，就地画一张）=====

/** 画一张"像二维码"的图：三个定位角 + 伪随机模块，只为版式预览 */
export function mockToolboxQr(text: string, scale: number, quiet: number): {
  data_url: string;
  modules: number;
  size: number;
  bytes: number;
} {
  const modules = 21 + Math.min(6, Math.floor(text.length / 32)) * 4;
  if (typeof document === "undefined") {
    return { data_url: "", modules, size: (modules + quiet * 2) * scale, bytes: 0 };
  }
  const side = (modules + quiet * 2) * scale;
  const canvas = document.createElement("canvas");
  canvas.width = side;
  canvas.height = side;
  const ctx = canvas.getContext("2d");
  if (!ctx) {
    return { data_url: "", modules, size: side, bytes: 0 };
  }
  ctx.fillStyle = "#ffffff";
  ctx.fillRect(0, 0, side, side);
  ctx.fillStyle = "#11141c";
  for (let y = 0; y < modules; y += 1) {
    for (let x = 0; x < modules; x += 1) {
      let dark = ((x * 73856093) ^ (y * 19349663)) % 97 < 48;
      const inFinder =
        (x < 7 && y < 7) ||
        (x >= modules - 7 && y < 7) ||
        (x < 7 && y >= modules - 7);
      if (inFinder) {
        const lx = x >= modules - 7 ? x - (modules - 7) : x;
        const ly = y >= modules - 7 ? y - (modules - 7) : y;
        const ring = Math.max(Math.abs(lx - 3), Math.abs(ly - 3));
        dark = ring === 3 || ring <= 1;
      }
      if (!dark) continue;
      ctx.fillRect((quiet + x) * scale, (quiet + y) * scale, scale, scale);
    }
  }
  return {
    data_url: canvas.toDataURL("image/png"),
    modules,
    size: side,
    bytes: 1024 + modules * 12,
  };
}

let mockImagePreviewCache: string | null = null;

/** 画一张"像截图"的假图（渐变底 + 假窗口色块），供图片卡预览 */
export function mockToolboxImagePreview(): string {
  if (mockImagePreviewCache) return mockImagePreviewCache;
  if (typeof document === "undefined") return "";
  const width = 1280;
  const height = 800;
  const canvas = document.createElement("canvas");
  canvas.width = width;
  canvas.height = height;
  const ctx = canvas.getContext("2d");
  if (!ctx) return "";
  const gradient = ctx.createLinearGradient(0, 0, width, height);
  gradient.addColorStop(0, "#1e293b");
  gradient.addColorStop(0.55, "#4338ca");
  gradient.addColorStop(1, "#0ea5e9");
  ctx.fillStyle = gradient;
  ctx.fillRect(0, 0, width, height);
  ctx.fillStyle = "rgba(255,255,255,0.10)";
  ctx.fillRect(80, 90, 1120, 620);
  ctx.fillStyle = "rgba(255,255,255,0.22)";
  ctx.fillRect(110, 120, 320, 18);
  for (let index = 0; index < 3; index += 1) {
    ctx.fillStyle = `rgba(255,255,255,${0.14 - index * 0.03})`;
    ctx.fillRect(130, 190 + index * 120, 360, 84);
  }
  mockImagePreviewCache = canvas.toDataURL("image/jpeg", 0.82);
  return mockImagePreviewCache;
}

// ===== 片段库 / 启动器预览数据 =====

export const mockSnippets: Snippet[] = [
  {
    id: "s1",
    name: "代码审查清单",
    body: "请按下面顺序审查这次改动：\n1. 有没有改变现有行为（兼容性）\n2. 错误分支是否都有中文提示\n3. 是否补了单测\n4. 有没有硬编码 / 过时数据",
    created_at: now - 86_400_000,
    updated_at: now - 3_600_000,
  },
  {
    id: "s2",
    name: "提交信息模板",
    body: "fix: 一句话说清修了什么\n\n- 原因：\n- 做法：\n- 影响面：",
    created_at: now - 172_800_000,
    updated_at: now - 7_200_000,
  },
  {
    id: "s3",
    name: "交接给下一个 Agent",
    body: "当前进度：\n已完成：\n未完成：\n注意点（坑）：\n下一步建议：",
    created_at: now - 259_200_000,
    updated_at: now - 172_800_000,
  },
];

export const mockProjects: LauncherProject[] = [
  { key: "agenthud-demo", display_path: "D:\\workspace\\agenthud-demo", sessions: 38 },
  { key: "agents/refactor-auth", display_path: "D:\\workspace\\agents\\refactor-auth", sessions: 12 },
  { key: "docs-site", display_path: "D:\\workspace\\docs-site", sessions: 4 },
];

// ===== 会议录音预览数据（浏览器预览没有 cpal，走 api.ts 的假会话状态机）=====

export const mockMeetingDevices: MeetingAudioDevice[] = [
  { id: "麦克风阵列 (Realtek Audio)", name: "麦克风阵列 (Realtek Audio)" },
  { id: "USB Conference Mic", name: "USB Conference Mic" },
];

export const mockMeetings: MeetingItem[] = [
  {
    id: "20261112-1015",
    name: "20261112-1015",
    started_at: now - 5_400_000,
    duration_ms: 3_620_000,
    size: 115_840_000,
    sample_rate: 16_000,
    device: "麦克风阵列 (Realtek Audio)",
    marks: [
      { ms: 640_000, label: "排期确认" },
      { ms: 1_820_000, label: "" },
      { ms: 3_100_000, label: "风险点" },
    ],
  },
  {
    id: "20261111-1602",
    name: "评审会",
    started_at: now - 86_400_000,
    duration_ms: 1_240_000,
    size: 39_680_000,
    sample_rate: 48_000,
    device: "USB Conference Mic",
    marks: [{ ms: 480_000, label: "行动项" }],
  },
];

/**
 * 「用量」页预览数据（详细版）：长模型名、≥ 10 万的大数值、一个未定价模型、
 * 非空 failedSources、档位粒度趋势、环比 prevSummary、来源维度行，
 * 模型行同时覆盖 avgTps 有值与 null 两种形态；按传入的 range 回显档位与
 * 对应趋势粒度（today → hour、7d/30d → day、all → month）。
 */
const mockLogModels = [
  { source: "zcode", model_id: "glm-5.4" },
  { source: "codex", model_id: "gpt-5.6" },
  { source: "claude", model_id: "claude-sonnet-4-6" },
] as const;

export const mockRequestLogDevices: DeviceInfo[] = [
  { device_id: "mock-mac", device_name: "Studio Mac", created_at: now },
];

export const mockRequestLogs: RequestLogRow[] = Array.from({ length: 28 }, (_, index) => {
  const model = mockLogModels[index % mockLogModels.length];
  const first = index === 0;
  const failed = index % 10 === 4;
  const cancelled = index % 10 === 6;
  return {
    ...model,
    row_key: `${model.source}|${index}`,
    provider_id: "preview",
    device: index % 7 === 2 ? mockRequestLogDevices[0].device_id : undefined,
    started_at: Math.max(new Date(now).setHours(0, 0, 0, 0), now - (index + 1) * 30_000),
    input_tokens: 72_600 - index * 150,
    output_tokens: failed ? 0 : 360 + index * 20,
    cache_read_tokens: index % 3 === 0 ? 72_420 - index * 150 : 0,
    cache_write_tokens: 0,
    reasoning_tokens: 0,
    total_tokens: 72_960 - index * 130,
    cost_usd: failed ? 0 : 0.21,
    cost_cny: failed ? 0 : 1.47,
    session_id: null,
    project: null,
    ttft_ms: first ? 6800 : failed ? null : 2400,
    duration_ms: failed ? null : first ? 9500 : 7100 + 950 * index,
    speed_tps: failed ? null : 44 + index,
    speed_quality: failed ? null : "generation",
    status: failed ? "error" : cancelled ? "cancelled" : "completed",
    error_code: failed || index === 8 ? "429" : null,
    retry_count: index === 8 ? 1 : 0,
  };
});

export function mockModelUsage(range?: string): ModelUsageOverview {
  const fromMs = new Date().setHours(0, 0, 0, 0);
  const normRange =
    range === "7d" || range === "30d" || range === "all" ? range : "today";
  const bucketKey =
    normRange === "7d" || normRange === "30d" ? "day" : normRange === "all" ? "month" : "hour";
  const DAY = 86_400_000;
  const pad2 = (n: number) => String(n).padStart(2, "0");
  const fmtDayKey = (ms: number) => {
    const d = new Date(ms);
    return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`;
  };

  /** 按权重做精确整数拆分（最大余数法），保证返回数组之和严格等于 total */
  const splitExact = (total: number, weights: number[]): number[] => {
    const n = weights.length;
    if (n === 0 || total <= 0) return Array.from({ length: n }, () => 0);
    const safe = weights.map((w) => (Number.isFinite(w) && w > 0 ? w : 0));
    const sumW = safe.reduce((s, w) => s + w, 0);
    if (sumW <= 0) return Array.from({ length: n }, () => 0);
    const exact = safe.map((w) => (total * w) / sumW);
    const floors = exact.map((v) => Math.floor(v));
    let rem = total - floors.reduce((s, v) => s + v, 0);
    const order = exact
      .map((v, idx) => ({ idx, frac: v - floors[idx] }))
      .sort((a, b) => b.frac - a.frac || a.idx - b.idx);
    for (let i = 0; i < rem && i < order.length; i++) {
      floors[order[i].idx] += 1;
    }
    return floors;
  };

  // 9 个基础模型，覆盖 6 个来源（claude / zcode / codex / dsh / opencode / minimaxcode）
  const baseModels: ModelUsageOverview["models"] = [
    {
      source: "claude",
      modelId: "anthropic/claude-sonnet-4-5-20261108-preview-with-long-slug",
      requests: 54,
      inputTokens: 1_920_000,
      outputTokens: 148_000,
      cacheReadTokens: 1_540_000,
      cacheWriteTokens: 185_000,
      totalTokens: 3_793_000,
      costUsd: 1.64,
      costCny: 11.81,
      hasPrice: true,
      cacheHitRate: 0.724,
      failedRequests: 1,
      cancelledRequests: 0,
      firstSeenMs: fromMs + 8 * HOUR,
      lastSeenMs: now - 12 * 60_000,
      avgDurationMs: 21_480.0,
      avgTtftMs: 1_830.0,
      avgTps: 68.9,
    },
    {
      source: "zcode",
      modelId: "zhipuai-coding-plan/glm-5.3-flash",
      requests: 47,
      inputTokens: 2_380_000,
      outputTokens: 164_000,
      cacheReadTokens: 1_820_000,
      cacheWriteTokens: 0,
      totalTokens: 2_544_000,
      costUsd: 0.56,
      costCny: 4.03,
      hasPrice: true,
      cacheHitRate: 0.765,
      failedRequests: 0,
      cancelledRequests: 2,
      firstSeenMs: fromMs + 1 * HOUR,
      lastSeenMs: now - 3 * 60_000,
      avgDurationMs: 9_120.0,
      avgTtftMs: 640.0,
      avgTps: 142.5,
    },
    {
      source: "codex",
      modelId: "openai/gpt-5.3-codex",
      requests: 34,
      inputTokens: 1_760_000,
      outputTokens: 112_000,
      cacheReadTokens: 1_390_000,
      cacheWriteTokens: 0,
      totalTokens: 1_872_000,
      costUsd: 1.18,
      costCny: 8.5,
      hasPrice: true,
      cacheHitRate: 0.79,
      failedRequests: 0,
      cancelledRequests: 0,
      firstSeenMs: fromMs + 10 * HOUR,
      lastSeenMs: now - 25 * 60_000,
      avgDurationMs: null,
      avgTtftMs: null,
      avgTps: null,
    },
    {
      source: "claude",
      modelId: "anthropic/claude-opus-4-5",
      requests: 19,
      inputTokens: 640_000,
      outputTokens: 68_000,
      cacheReadTokens: 480_000,
      cacheWriteTokens: 92_000,
      totalTokens: 1_280_000,
      costUsd: 2.15,
      costCny: 15.48,
      hasPrice: true,
      cacheHitRate: 0.696,
      failedRequests: 0,
      cancelledRequests: 1,
      firstSeenMs: fromMs + 9 * HOUR,
      lastSeenMs: now - 48 * 60_000,
      avgDurationMs: 28_600.0,
      avgTtftMs: 2_310.0,
      avgTps: 45.2,
    },
    {
      source: "opencode",
      modelId: "qwen/qwen3-coder-480b",
      requests: 29,
      inputTokens: 980_000,
      outputTokens: 74_000,
      cacheReadTokens: 620_000,
      cacheWriteTokens: 0,
      totalTokens: 1_054_000,
      costUsd: 0.34,
      costCny: 2.45,
      hasPrice: true,
      cacheHitRate: 0.633,
      failedRequests: 0,
      cancelledRequests: 0,
      firstSeenMs: fromMs + 10 * HOUR,
      lastSeenMs: now - 35 * 60_000,
      avgDurationMs: 11_800.0,
      avgTtftMs: 790.0,
      avgTps: 94.1,
    },
    {
      source: "dsh",
      modelId: "deepseek-reasoner",
      requests: 18,
      inputTokens: 680_000,
      outputTokens: 56_000,
      cacheReadTokens: 390_000,
      cacheWriteTokens: 0,
      totalTokens: 736_000,
      costUsd: 0.24,
      costCny: 1.73,
      hasPrice: true,
      cacheHitRate: 0.574,
      failedRequests: 2,
      cancelledRequests: 1,
      firstSeenMs: fromMs + 11 * HOUR,
      lastSeenMs: now - 2 * HOUR,
      avgDurationMs: 34_700.0,
      avgTtftMs: 4_210.0,
      avgTps: 18.4,
    },
    {
      source: "zcode",
      modelId: "zhipuai-coding-plan/glm-5-plus",
      requests: 16,
      inputTokens: 510_000,
      outputTokens: 39_000,
      cacheReadTokens: 310_000,
      cacheWriteTokens: 0,
      totalTokens: 549_000,
      costUsd: 0.29,
      costCny: 2.09,
      hasPrice: true,
      cacheHitRate: 0.608,
      failedRequests: 0,
      cancelledRequests: 0,
      firstSeenMs: fromMs + 14 * HOUR,
      lastSeenMs: now - 70 * 60_000,
      avgDurationMs: 14_200.0,
      avgTtftMs: 1_050.0,
      avgTps: 81.0,
    },
    {
      source: "minimaxcode",
      modelId: "abab7-series/minimax-m3-coder-128b-instruct-extended-context",
      requests: 11,
      inputTokens: 320_000,
      outputTokens: 22_000,
      cacheReadTokens: 0,
      cacheWriteTokens: 68_000,
      totalTokens: 410_000,
      costUsd: 0,
      costCny: 0,
      hasPrice: false,
      cacheHitRate: null,
      failedRequests: 0,
      cancelledRequests: 0,
      firstSeenMs: fromMs + 16 * HOUR,
      lastSeenMs: now - 50 * 60_000,
      avgDurationMs: 12_300.0,
      avgTtftMs: null,
      avgTps: null,
    },
    {
      source: "codex",
      modelId: "openai/o4-mini-high",
      requests: 9,
      inputTokens: 240_000,
      outputTokens: 31_000,
      cacheReadTokens: 150_000,
      cacheWriteTokens: 0,
      totalTokens: 271_000,
      costUsd: 0.19,
      costCny: 1.37,
      hasPrice: true,
      cacheHitRate: 0.625,
      failedRequests: 0,
      cancelledRequests: 0,
      firstSeenMs: fromMs + 11 * HOUR,
      lastSeenMs: now - 95 * 60_000,
      avgDurationMs: 18_400.0,
      avgTtftMs: 2_100.0,
      avgTps: 62.3,
    },
  ];

  // 7d/30d/all 按档位放大倍率并派生 5 个不同短模型名（避免在超长 slug 尾部拼后缀导致截断重名）
  const extraModelIds = [
    "anthropic/claude-haiku-4-5",
    "zhipuai-coding-plan/glm-4.7-air",
    "openai/gpt-5.1-codex-mini",
    "anthropic/claude-sonnet-4-0",
    "qwen/qwen3-32b-fast",
  ];
  const rangeScale =
    normRange === "today" ? 1 : normRange === "7d" ? 3.6 : normRange === "30d" ? 11.4 : 38.0;
  const scaleRow = (
    row: (typeof baseModels)[number],
    overrideModelId: string | null,
    scale: number
  ): (typeof baseModels)[number] => ({
    ...row,
    modelId: overrideModelId ?? row.modelId,
    requests: Math.max(1, Math.round(row.requests * scale)),
    inputTokens: Math.round(row.inputTokens * scale),
    outputTokens: Math.round(row.outputTokens * scale),
    cacheReadTokens: Math.round(row.cacheReadTokens * scale),
    cacheWriteTokens: Math.round(row.cacheWriteTokens * scale),
    totalTokens: Math.round(row.totalTokens * scale),
    costUsd: Math.round(row.costUsd * scale * 100) / 100,
    costCny: Math.round(row.costCny * scale * 100) / 100,
    failedRequests: Math.round(row.failedRequests * Math.min(scale, 4)),
    cancelledRequests: Math.round(row.cancelledRequests * Math.min(scale, 4)),
  });
  const models: ModelUsageOverview["models"] =
    normRange === "today"
      ? baseModels
      : [
          ...baseModels.map((row) => scaleRow(row, null, rangeScale)),
          ...baseModels
            .slice(0, extraModelIds.length)
            .map((row, idx) => scaleRow(row, extraModelIds[idx], rangeScale * 0.42)),
        ];

  // 由 models 精确合并生成 6 个来源行（含活跃天数），保证 bySource 各字段之和与 summary 完全一致
  const sourceOrder = ["claude", "zcode", "codex", "opencode", "dsh", "minimaxcode"];
  const sourceActiveDaysMap: Record<string, Record<string, number>> = {
    today: { claude: 1, zcode: 1, codex: 1, opencode: 1, dsh: 1, minimaxcode: 1 },
    "7d": { claude: 7, zcode: 7, codex: 6, opencode: 5, dsh: 4, minimaxcode: 3 },
    "30d": { claude: 26, zcode: 24, codex: 21, opencode: 17, dsh: 12, minimaxcode: 8 },
    all: { claude: 128, zcode: 112, codex: 94, opencode: 62, dsh: 45, minimaxcode: 29 },
  };
  const bySource: ModelUsageOverview["bySource"] = sourceOrder.map((source) => {
    const group = models.filter((row) => row.source === source);
    const inputTokens = group.reduce((s, r) => s + r.inputTokens, 0);
    const outputTokens = group.reduce((s, r) => s + r.outputTokens, 0);
    const cacheReadTokens = group.reduce((s, r) => s + r.cacheReadTokens, 0);
    const cacheWriteTokens = group.reduce((s, r) => s + r.cacheWriteTokens, 0);
    const separate = source === "claude" || source === "kimi";
    const denom = separate ? inputTokens + cacheReadTokens + cacheWriteTokens : inputTokens;
    const costUsdCents = group.reduce((s, r) => s + Math.round(r.costUsd * 100), 0);
    const costCnyCents = group.reduce((s, r) => s + Math.round(r.costCny * 100), 0);
    return {
      source,
      requests: group.reduce((s, r) => s + r.requests, 0),
      inputTokens,
      outputTokens,
      cacheReadTokens,
      cacheWriteTokens,
      totalTokens: group.reduce((s, r) => s + r.totalTokens, 0),
      costUsd: costUsdCents / 100,
      costCny: costCnyCents / 100,
      cacheHitRate: denom > 0 ? cacheReadTokens / denom : null,
      failedRequests: group.reduce((s, r) => s + r.failedRequests, 0),
      cancelledRequests: group.reduce((s, r) => s + r.cancelledRequests, 0),
      activeDays: sourceActiveDaysMap[normRange][source] ?? 1,
    };
  });

  // 从 bySource 精确汇总 summary，保证 models / bySource / summary / trendBuckets 四者完全自洽
  const totalRequestsSum = bySource.reduce((s, r) => s + r.requests, 0);
  const totalInputSum = bySource.reduce((s, r) => s + r.inputTokens, 0);
  const totalOutputSum = bySource.reduce((s, r) => s + r.outputTokens, 0);
  const totalCacheReadSum = bySource.reduce((s, r) => s + r.cacheReadTokens, 0);
  const totalCacheWriteSum = bySource.reduce((s, r) => s + r.cacheWriteTokens, 0);
  const totalTokensSum = bySource.reduce((s, r) => s + r.totalTokens, 0);
  const totalCostUsdCents = bySource.reduce((s, r) => s + Math.round(r.costUsd * 100), 0);
  const totalCostCnyCents = bySource.reduce((s, r) => s + Math.round(r.costCny * 100), 0);
  const totalCostUsd = totalCostUsdCents / 100;
  const totalCostCny = totalCostCnyCents / 100;
  const totalFailed = bySource.reduce((s, r) => s + r.failedRequests, 0);
  const totalCancelled = bySource.reduce((s, r) => s + r.cancelledRequests, 0);
  const totalCacheDenom = bySource.reduce((s, r) => {
    const separate = r.source === "claude" || r.source === "kimi";
    return s + (separate ? r.inputTokens + r.cacheReadTokens + r.cacheWriteTokens : r.inputTokens);
  }, 0);

  // 构建各档位趋势桶骨架，并将 bySource 按权重精确拆入活跃桶，保证桶之和与 summary 零误差一致
  const currentHour = new Date(now).getHours();
  const buildBucketSlots = (): { fromMs: number; toMs: number; label: string; active: boolean }[] => {
    if (bucketKey === "hour") {
      const preferredHours = [1, 8, 10, 11, 14, 16, 19, 21];
      let activeHours = preferredHours.filter((h) => h <= currentHour);
      if (activeHours.length === 0) {
        activeHours = Array.from({ length: currentHour + 1 }, (_, i) => i);
      } else if (activeHours.length < 3 && currentHour >= 2) {
        const set = new Set(activeHours);
        for (let h = 0; h <= currentHour; h += Math.max(1, Math.floor(currentHour / 3))) {
          set.add(h);
        }
        set.add(currentHour);
        activeHours = [...set].sort((a, b) => a - b);
      }
      const activeSet = new Set(activeHours);
      return Array.from({ length: 24 }, (_, hour) => ({
        fromMs: fromMs + hour * HOUR,
        toMs: fromMs + (hour + 1) * HOUR,
        label: `${pad2(hour)}:00`,
        active: activeSet.has(hour),
      }));
    }
    if (bucketKey === "day") {
      const count = normRange === "7d" ? 7 : 30;
      const zeroStep = count === 7 ? 5 : 4;
      return Array.from({ length: count }, (_, i) => {
        const dayStart = fromMs - (count - 1 - i) * DAY;
        const d = new Date(dayStart);
        return {
          fromMs: dayStart,
          toMs: dayStart + DAY,
          label: `${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`,
          active: i % zeroStep !== 2,
        };
      });
    }
    const base = new Date();
    return Array.from({ length: 24 }, (_, i) => {
      const offset = 23 - i;
      const monthStart = new Date(base.getFullYear(), base.getMonth() - offset, 1);
      const monthEnd = new Date(base.getFullYear(), base.getMonth() - offset + 1, 1);
      return {
        fromMs: monthStart.getTime(),
        toMs: monthEnd.getTime(),
        label: `${monthStart.getFullYear()}-${pad2(monthStart.getMonth() + 1)}`,
        active: i % 5 !== 2,
      };
    });
  };

  const slots = buildBucketSlots();
  const activeIndices = slots.map((s, idx) => (s.active ? idx : -1)).filter((idx) => idx >= 0);
  const bucketAcc = slots.map((slot) => ({
    fromMs: slot.fromMs,
    toMs: slot.toMs,
    label: slot.label,
    requests: 0,
    inputTokens: 0,
    outputTokens: 0,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    totalTokens: 0,
    costUsdCents: 0,
    costCnyCents: 0,
    bySource: [] as { source: string; requests: number; totalTokens: number }[],
  }));

  // 逐来源按起伏权重拆入活跃桶：先拆请求数，再按实际请求权重拆 Token 四拆与花费
  bySource.forEach((srcRow, srcIdx) => {
    if (activeIndices.length === 0) return;
    const rawWeights = activeIndices.map((slotIdx, k) => {
      // 制造自然的高低峰起伏（上午/中段较高，部分次要来源只在部分桶出现）
      const wave = 1.4 + Math.sin((k + 1) * 0.95 + srcIdx * 1.15) * 0.85;
      const sparse = srcIdx >= 3 && (slotIdx + srcIdx) % 3 === 1 ? 0 : 1;
      return Math.max(0, wave * sparse);
    });
    const weights = rawWeights.some((w) => w > 0) ? rawWeights : activeIndices.map(() => 1);
    const reqParts = splitExact(srcRow.requests, weights);
    const tokWeights = reqParts.map((req, k) =>
      req > 0 ? req * (0.82 + ((k * 7 + srcIdx * 5) % 9) * 0.045) : 0
    );
    const inputParts = splitExact(srcRow.inputTokens, tokWeights);
    const outputParts = splitExact(srcRow.outputTokens, tokWeights);
    const cacheReadParts = splitExact(srcRow.cacheReadTokens, tokWeights);
    const cacheWriteParts = splitExact(srcRow.cacheWriteTokens, tokWeights);
    const totalParts = splitExact(srcRow.totalTokens, tokWeights);
    const usdParts = splitExact(Math.round(srcRow.costUsd * 100), tokWeights);
    const cnyParts = splitExact(Math.round(srcRow.costCny * 100), tokWeights);

    activeIndices.forEach((slotIdx, k) => {
      const req = reqParts[k];
      const tot = totalParts[k];
      if (req <= 0 && tot <= 0) return;
      const acc = bucketAcc[slotIdx];
      acc.requests += req;
      acc.inputTokens += inputParts[k];
      acc.outputTokens += outputParts[k];
      acc.cacheReadTokens += cacheReadParts[k];
      acc.cacheWriteTokens += cacheWriteParts[k];
      acc.totalTokens += tot;
      acc.costUsdCents += usdParts[k];
      acc.costCnyCents += cnyParts[k];
      acc.bySource.push({ source: srcRow.source, requests: req, totalTokens: tot });
    });
  });

  const trendBuckets: ModelUsageOverview["trend"]["buckets"] = bucketAcc.map((acc) => ({
    fromMs: acc.fromMs,
    toMs: acc.toMs,
    label: acc.label,
    requests: acc.requests,
    inputTokens: acc.inputTokens,
    outputTokens: acc.outputTokens,
    cacheReadTokens: acc.cacheReadTokens,
    cacheWriteTokens: acc.cacheWriteTokens,
    totalTokens: acc.totalTokens,
    costUsd: acc.costUsdCents / 100,
    costCny: acc.costCnyCents / 100,
    bySource: acc.bySource.sort((a, b) => b.totalTokens - a.totalTokens),
  }));

  // 项目分组（含 1 个「未归类」组，按 totalTokens 降序）
  const baseProjects: ModelUsageOverview["projects"]["rows"] = [
    {
      key: "d:/code/AgentHUD",
      label: "AgentHUD",
      subtitle: null,
      modelsCount: 5,
      requests: Math.round(92 * rangeScale),
      inputTokens: Math.round(3_640_000 * rangeScale),
      outputTokens: Math.round(284_000 * rangeScale),
      cacheReadTokens: Math.round(2_710_000 * rangeScale),
      cacheWriteTokens: Math.round(198_000 * rangeScale),
      totalTokens: Math.round(4_820_000 * rangeScale),
      costUsd: Math.round(2.94 * rangeScale * 100) / 100,
      costCny: Math.round(21.17 * rangeScale * 100) / 100,
      failedRequests: 1,
      firstSeenMs: fromMs + 8 * HOUR,
      lastSeenMs: now - 3 * 60_000,
      avgDurationMs: 16_420,
    },
    {
      key: "",
      label: "未归类",
      subtitle: null,
      modelsCount: 3,
      requests: Math.round(63 * rangeScale),
      inputTokens: Math.round(2_890_000 * rangeScale),
      outputTokens: Math.round(203_000 * rangeScale),
      cacheReadTokens: Math.round(2_130_000 * rangeScale),
      cacheWriteTokens: 0,
      totalTokens: Math.round(3_093_000 * rangeScale),
      costUsd: Math.round(0.85 * rangeScale * 100) / 100,
      costCny: Math.round(6.12 * rangeScale * 100) / 100,
      failedRequests: 0,
      firstSeenMs: fromMs + 1 * HOUR,
      lastSeenMs: now - 5 * 60_000,
      avgDurationMs: 10_400,
    },
    {
      key: "d:/code/token-monitor",
      label: "token-monitor",
      subtitle: null,
      modelsCount: 4,
      requests: Math.round(38 * rangeScale),
      inputTokens: Math.round(1_580_000 * rangeScale),
      outputTokens: Math.round(126_000 * rangeScale),
      cacheReadTokens: Math.round(1_120_000 * rangeScale),
      cacheWriteTokens: Math.round(82_000 * rangeScale),
      totalTokens: Math.round(2_190_000 * rangeScale),
      costUsd: Math.round(1.62 * rangeScale * 100) / 100,
      costCny: Math.round(11.66 * rangeScale * 100) / 100,
      failedRequests: 0,
      firstSeenMs: fromMs + 9 * HOUR,
      lastSeenMs: now - 25 * 60_000,
      avgDurationMs: 19_200,
    },
    {
      key: "d:/code/zcode-cli",
      label: "zcode-cli",
      subtitle: null,
      modelsCount: 3,
      requests: Math.round(25 * rangeScale),
      inputTokens: Math.round(890_000 * rangeScale),
      outputTokens: Math.round(68_000 * rangeScale),
      cacheReadTokens: Math.round(540_000 * rangeScale),
      cacheWriteTokens: Math.round(45_000 * rangeScale),
      totalTokens: Math.round(1_260_000 * rangeScale),
      costUsd: Math.round(0.76 * rangeScale * 100) / 100,
      costCny: Math.round(5.47 * rangeScale * 100) / 100,
      failedRequests: 1,
      firstSeenMs: fromMs + 10 * HOUR,
      lastSeenMs: now - 48 * 60_000,
      avgDurationMs: 14_800,
    },
    {
      key: "d:/code/docs-site",
      label: "docs-site",
      subtitle: null,
      modelsCount: 2,
      requests: Math.round(14 * rangeScale),
      inputTokens: Math.round(390_000 * rangeScale),
      outputTokens: Math.round(31_000 * rangeScale),
      cacheReadTokens: Math.round(210_000 * rangeScale),
      cacheWriteTokens: Math.round(20_000 * rangeScale),
      totalTokens: Math.round(680_000 * rangeScale),
      costUsd: Math.round(0.31 * rangeScale * 100) / 100,
      costCny: Math.round(2.23 * rangeScale * 100) / 100,
      failedRequests: 1,
      firstSeenMs: fromMs + 11 * HOUR,
      lastSeenMs: now - 2 * HOUR,
      avgDurationMs: 22_100,
    },
    {
      key: "d:/code/lab-scripts",
      label: "lab-scripts",
      subtitle: null,
      modelsCount: 2,
      requests: Math.round(11 * rangeScale),
      inputTokens: Math.round(250_000 * rangeScale),
      outputTokens: Math.round(22_000 * rangeScale),
      cacheReadTokens: Math.round(110_000 * rangeScale),
      cacheWriteTokens: 0,
      totalTokens: Math.round(466_000 * rangeScale),
      costUsd: Math.round(0.11 * rangeScale * 100) / 100,
      costCny: Math.round(0.79 * rangeScale * 100) / 100,
      failedRequests: 0,
      firstSeenMs: fromMs + 16 * HOUR,
      lastSeenMs: now - 3 * HOUR,
      avgDurationMs: 11_300,
    },
  ];

  // 会话分组（按 lastSeenMs 降序）
  const baseSessions: ModelUsageOverview["sessions"]["rows"] = [
    {
      key: "0196e8c4-7f2a-7b80-9a1c-4d2e5f6a7b8c",
      label: "0196e8c4…",
      subtitle: "d:/code/AgentHUD",
      modelsCount: 2,
      requests: 31,
      inputTokens: 1_240_000,
      outputTokens: 96_000,
      cacheReadTokens: 940_000,
      cacheWriteTokens: 74_000,
      totalTokens: 1_650_000,
      costUsd: 1.08,
      costCny: 7.78,
      failedRequests: 0,
      firstSeenMs: fromMs + 9 * HOUR,
      lastSeenMs: now - 3 * 60_000,
      avgDurationMs: 13_400,
    },
    {
      key: "sess_20261201_ui_redesign_01",
      label: "sess_202…",
      subtitle: "d:/code/AgentHUD",
      modelsCount: 3,
      requests: 28,
      inputTokens: 1_120_000,
      outputTokens: 84_000,
      cacheReadTokens: 860_000,
      cacheWriteTokens: 68_000,
      totalTokens: 1_480_000,
      costUsd: 1.32,
      costCny: 9.5,
      failedRequests: 1,
      firstSeenMs: fromMs + 8 * HOUR,
      lastSeenMs: now - 12 * 60_000,
      avgDurationMs: 20_600,
    },
    {
      key: "0196e89b-31d0-73a1-8c04-a9b8c7d6e5f4",
      label: "0196e89b…",
      subtitle: "d:/code/token-monitor",
      modelsCount: 2,
      requests: 24,
      inputTokens: 980_000,
      outputTokens: 72_000,
      cacheReadTokens: 730_000,
      cacheWriteTokens: 0,
      totalTokens: 1_052_000,
      costUsd: 0.74,
      costCny: 5.33,
      failedRequests: 0,
      firstSeenMs: fromMs + 10 * HOUR,
      lastSeenMs: now - 25 * 60_000,
      avgDurationMs: null,
    },
    {
      key: "oc-9a4e1b2c",
      label: "oc-9a4e1b2c",
      subtitle: "d:/code/zcode-cli",
      modelsCount: 1,
      requests: 19,
      inputTokens: 640_000,
      outputTokens: 51_000,
      cacheReadTokens: 410_000,
      cacheWriteTokens: 0,
      totalTokens: 691_000,
      costUsd: 0.23,
      costCny: 1.66,
      failedRequests: 0,
      firstSeenMs: fromMs + 10 * HOUR,
      lastSeenMs: now - 38 * 60_000,
      avgDurationMs: 11_800,
    },
    {
      key: "zc-7710a9f2e4c190",
      label: "zc-7710a…",
      subtitle: null,
      modelsCount: 2,
      requests: 22,
      inputTokens: 820_000,
      outputTokens: 61_000,
      cacheReadTokens: 590_000,
      cacheWriteTokens: 0,
      totalTokens: 881_000,
      costUsd: 0.21,
      costCny: 1.51,
      failedRequests: 0,
      firstSeenMs: fromMs + 1 * HOUR,
      lastSeenMs: now - 54 * 60_000,
      avgDurationMs: 9_800,
    },
    {
      key: "dsh-20261201-reasoner-8821",
      label: "dsh-2026…",
      subtitle: "d:/code/docs-site",
      modelsCount: 1,
      requests: 13,
      inputTokens: 490_000,
      outputTokens: 41_000,
      cacheReadTokens: 280_000,
      cacheWriteTokens: 0,
      totalTokens: 531_000,
      costUsd: 0.17,
      costCny: 1.22,
      failedRequests: 2,
      firstSeenMs: fromMs + 11 * HOUR,
      lastSeenMs: now - 2 * HOUR,
      avgDurationMs: 34_700,
    },
    {
      key: "mm-coder-44a812",
      label: "mm-coder…",
      subtitle: "d:/code/lab-scripts",
      modelsCount: 1,
      requests: 11,
      inputTokens: 320_000,
      outputTokens: 22_000,
      cacheReadTokens: 0,
      cacheWriteTokens: 68_000,
      totalTokens: 410_000,
      costUsd: 0,
      costCny: 0,
      failedRequests: 0,
      firstSeenMs: fromMs + 16 * HOUR,
      lastSeenMs: now - 3 * HOUR,
      avgDurationMs: 12_300,
    },
  ];

  // 时段热力图：仅今日（1×24）与近 7 天（7×24）提供，且每日之和与对应趋势桶一致；30d / all 为 null
  let heat: ModelUsageOverview["heat"] = null;
  if (normRange === "today") {
    heat = {
      days: [fmtDayKey(fromMs)],
      cols: 24,
      tokens: trendBuckets.map((b) => b.totalTokens),
    };
  } else if (normRange === "7d") {
    const days = Array.from({ length: 7 }, (_, i) => fmtDayKey(fromMs - (6 - i) * DAY));
    const tokens: number[] = [];
    for (let d = 0; d < 7; d++) {
      const dayTotal = trendBuckets[d]?.totalTokens ?? 0;
      const maxHour = d === 6 ? currentHour : 23;
      const hourWeights = Array.from({ length: 24 }, (_, h) => {
        if (h > maxHour) return 0;
        const seed = (d * 17 + h * 13) % 19;
        const workHour = (h >= 9 && h <= 12) || (h >= 14 && h <= 18) || (h >= 20 && h <= 22);
        const lateNight = h === 0 || h === 1 || h === 23;
        if (workHour && seed > 3) return seed + d + 2;
        if (lateNight && seed > 12) return seed * 0.35;
        return 0;
      });
      const safeWeights = hourWeights.some((w) => w > 0)
        ? hourWeights
        : Array.from({ length: 24 }, (_, h) => (h <= maxHour ? 1 : 0));
      tokens.push(...splitExact(dayTotal, safeWeights));
    }
    heat = { days, cols: 24, tokens };
  }

  const summary: ModelUsageOverview["summary"] = {
    requests: totalRequestsSum,
    // 含空模型名历史失败行（失败率分母口径），必须 ≥ requests
    totalRequests: totalRequestsSum + 2,
    inputTokens: totalInputSum,
    outputTokens: totalOutputSum,
    cacheReadTokens: totalCacheReadSum,
    cacheWriteTokens: totalCacheWriteSum,
    totalTokens: totalTokensSum,
    costUsd: totalCostUsd,
    costCny: totalCostCny,
    cacheHitRate: totalCacheDenom > 0 ? totalCacheReadSum / totalCacheDenom : null,
    failedRequests: totalFailed,
    cancelledRequests: totalCancelled,
    modelsCount: models.length,
    sourcesCount: bySource.length,
    activeDays: normRange === "today" ? 1 : normRange === "7d" ? 7 : normRange === "30d" ? 26 : 128,
    streakDays: 14,
  };

  return {
    range: normRange,
    fromMs:
      normRange === "7d"
        ? fromMs - 6 * DAY
        : normRange === "30d"
          ? fromMs - 29 * DAY
          : normRange === "all"
            ? 0
            : fromMs,
    toMs: now,
    currency: "cny",
    summary,
    models,
    truncated: false,
    failedSources: [],
    generatedAt: now,
    prevSummary:
      normRange === "all"
        ? null
        : {
            requests: Math.round(totalRequestsSum * 0.86),
            totalTokens: Math.round(totalTokensSum * 0.62),
            costUsd: Math.round(totalCostUsd * 0.72 * 100) / 100,
            costCny: Math.round(totalCostCny * 0.72 * 100) / 100,
          },
    trend: {
      bucket: bucketKey,
      buckets: trendBuckets,
      trendTruncated: false,
    },
    bySource,
    projects: {
      rows: baseProjects,
      truncated: false,
    },
    sessions: {
      rows: baseSessions,
      truncated: false,
    },
    heat,
  };
}
