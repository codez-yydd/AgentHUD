/**
 * 速度悬浮窗的轻量双语词典（zh / en）。与主窗口共用 localStorage `zbar-locale`；
 * 不依赖主窗口 i18n 运行时，保持悬浮窗 bundle 轻量。
 */
export type SpeedLocale = "zh" | "en";

const zh = {
  "status.idle": "待命",
  "status.cruise": "巡航",
  "status.boost": "加速",
  "status.overdrive": "超频",
  "status.redline": "红线",
  "status.subIdle": "等待模型输出",
  "unit.tps": "tok/s",
  "unit.estimated": "≈ 估算",
  "unit.measured": "实测",

  "card.performance": "性能 · 首字",
  "card.performanceShort": "首字",
  "perf.ttft": "首字延迟",
  "perf.fastest": "最快模型",
  "perf.streams": "并发流",
  "perf.peak": "峰值",
  "perf.none": "暂无首字样本",
  "perf.samples": "近窗样本 {n}",

  "card.cost": "费用",
  "cost.today": "今日花费",
  "cost.perM": "每百万 Token",
  "cost.none": "暂无费用数据",
  "cost.note": "按 AgentHUD 价格表估算",

  "card.models": "模型速度",
  "models.empty": "暂无活跃模型",
  "models.emptySub": "模型开始输出后实时出现",
  "models.more": "另 {n} 个模型",
  "models.concurrency": "{n} 路并发",

  "card.today": "今日用量",
  "today.tokens": "Token 总量",
  "today.cost": "今日花费",
  "today.active": "活跃会话",
  "today.streams": "并发流",
  "today.window": "近 {s}s 窗口",
  "today.none": "今日用量采集尚未就绪",

  "card.quota": "额度",
  "quota.empty": "暂无额度数据",
  "quota.emptySub": "额度采集就绪后显示",
  "quota.used": "已用 {pct}%",
  "quota.left": "余 {pct}%",
  "quota.reset": "后重置",
  "quota.balance": "余额",
  "quota.more": "+{n}",

  "mode.dashboard": "仪表盘",
  "mode.character": "角色",
  "toolbar.modeToDashboard": "切换到速度仪表盘",
  "toolbar.modeToCharacter": "切换到角色模式",
  "toolbar.auto": "正在自动跟随最快模型",
  "toolbar.autoAction": "取消固定，跟随最快模型",
  "toolbar.pin": "固定显示 {name}",
  "toolbar.pinAction": "固定当前角色",
  "toolbar.fixed": "已固定",
  "toolbar.passthrough": "鼠标穿透中 · 可在设置页关闭",
  "toolbar.drag": "拖动窗口",

  "char.loading": "正在加载立绘…",
  "char.local": "本地角色包 · 只读",
  "char.missing": "角色库暂无可用角色",
  "char.error": "角色包无法显示，请检查资源和 WebGL2",
  "char.download": "正在下载角色包…",
  "char.failed": "下载失败，请检查网络或添加角色目录",
  "char.retry": "重试",
  "char.portrait": "本地自选图",

  "badge.preview": "浏览器预览 · 模拟数据",
  "badge.live": "实时",
  "badge.stale": "连接中断 · 显示最近数据",

  "a11y.gauge": "速度仪表盘：{tps} tok/s，{status}",
  "a11y.character": "角色 {name}，速度 {tps} tok/s",
  "a11y.estimated": "包含估算值",
} as const;

export type SpeedMessageKey = keyof typeof zh;

const en: Record<SpeedMessageKey, string> = {
  "status.idle": "Idle",
  "status.cruise": "Cruising",
  "status.boost": "Boosting",
  "status.overdrive": "Overdrive",
  "status.redline": "Redline",
  "status.subIdle": "Waiting for model output",
  "unit.tps": "tok/s",
  "unit.estimated": "≈ est.",
  "unit.measured": "measured",

  "card.performance": "Performance · TTFT",
  "card.performanceShort": "TTFT",
  "perf.ttft": "First token",
  "perf.fastest": "Fastest model",
  "perf.streams": "Streams",
  "perf.peak": "Peak",
  "perf.none": "No first-token samples yet",
  "perf.samples": "{n} samples in window",

  "card.cost": "Cost",
  "cost.today": "Today",
  "cost.perM": "Per million tokens",
  "cost.none": "No cost data yet",
  "cost.note": "Estimated with AgentHUD price table",

  "card.models": "Model speed",
  "models.empty": "No active models",
  "models.emptySub": "Appears live when a model outputs",
  "models.more": "+{n} more models",
  "models.concurrency": "{n} parallel",

  "card.today": "Today",
  "today.tokens": "Total tokens",
  "today.cost": "Today's cost",
  "today.active": "Active sessions",
  "today.streams": "Streams",
  "today.window": "Last {s}s window",
  "today.none": "Today's usage is not ready yet",

  "card.quota": "Quota",
  "quota.empty": "No quota data yet",
  "quota.emptySub": "Shown once quota data arrives",
  "quota.used": "{pct}% used",
  "quota.left": "{pct}% left",
  "quota.reset": "until reset",
  "quota.balance": "Balance",
  "quota.more": "+{n}",

  "mode.dashboard": "Gauge",
  "mode.character": "Character",
  "toolbar.modeToDashboard": "Switch to speed gauge",
  "toolbar.modeToCharacter": "Switch to character mode",
  "toolbar.auto": "Following the fastest model",
  "toolbar.autoAction": "Unpin and follow the fastest model",
  "toolbar.pin": "Pin {name}",
  "toolbar.pinAction": "Pin this character",
  "toolbar.fixed": "Pinned",
  "toolbar.passthrough": "Click-through on · turn off in Settings",
  "toolbar.drag": "Drag window",

  "char.loading": "Loading portrait…",
  "char.local": "Local character pack · read-only",
  "char.missing": "No characters installed",
  "char.error": "Check the character pack and WebGL2 support",
  "char.download": "Downloading character…",
  "char.failed": "Download failed. Check your connection or add a folder.",
  "char.retry": "Retry",
  "char.portrait": "Local image",

  "badge.preview": "Browser preview · demo data",
  "badge.live": "Live",
  "badge.stale": "Disconnected · showing last data",

  "a11y.gauge": "Speed gauge: {tps} tok/s, {status}",
  "a11y.character": "Character {name}, {tps} tok/s",
  "a11y.estimated": "Includes estimates",
};

export type SpeedT = (key: SpeedMessageKey, vars?: Record<string, string | number>) => string;

const DICTS: Record<SpeedLocale, Record<SpeedMessageKey, string>> = { zh, en };

export function makeT(locale: SpeedLocale): SpeedT {
  const dict = DICTS[locale] ?? zh;
  return (key, vars) => {
    const raw = dict[key] ?? zh[key] ?? key;
    if (!vars) return raw;
    return raw.replace(/\{(\w+)\}/g, (m, name: string) => (name in vars ? String(vars[name]) : m));
  };
}

export function readSpeedLocale(): SpeedLocale {
  try {
    const v = localStorage.getItem("zbar-locale");
    if (v === "en" || v === "zh") return v;
  } catch {
    /* ignore */
  }
  return (typeof navigator !== "undefined" ? navigator.language || "zh" : "zh")
    .toLowerCase()
    .startsWith("zh")
    ? "zh"
    : "en";
}
