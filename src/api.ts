import { invoke } from "@tauri-apps/api/core";
import { broadcastSyncConfigChanged } from "./syncConfigEvents";
import type {
  AccountsState,
  AccountMeta,
  AccountQuotaEntry,
  AgentThemeState,
  AgentQuotaSnapshot,
  AppSettings,
  AutoCleanupConfig,
  CaptureOutcome,
  CacheHitComparison,
  CleanupResult,
  CleanupStatus,
  ClaudeSnapshot,
  CodexSnapshot,
  CostResult,
  CredentialSourceOverview,
  Currency,
  CurrencyMode,
  CurrencySetting,
  CursorConfig,
  CursorSnapshot,
  CursorEventUsage,
  DeviceInfo,
  DshSnapshot,
  KimiSnapshot,
  KimiDeviceAuthInfo,
  KimiDevicePollResult,
  MergeResult,
  MinimaxcodeSnapshot,
  ModelInfo,
  ModelSpeedResponse,
  ModelSpeedScope,
  ModelSpeedWindow,
  ModelsdevSyncResult,
  CopilotQuota,
  LocalUsageSnapshot,
  OpencodeSnapshot,
  PricingConfig,
  PricingDiff,
  ApplyPriceItem,
  ProjectSummary,
  ProviderQuotaEntry,
  ProviderQuotaHistorySnapshot,
  ProxyConfig,
  QuotaResult,
  QuotaSnapshot,
  RegisterRequest,
  RenameResult,
  RemoteSnapshot,
  RemoteAgentQuotaSnapshot,
  RemoteUsage,
  ReportCacheComparisonRequest,
  EquivalentCost,
  ReferenceTable,
  RequestLogModelCount,
  RequestLogRow,
  CodexQuotaAnalysis,
  RequestLogScope,
  RequestLogSource,
  RequestLogsPage,
  SessionFeed,
  SessionToolFeed,
  SessionsPage,
  PetConfig,
  CustomPetEntry,
  SessionHudConfig,
  CredentialKind,
  ProviderCredentialMeta,
  ShortcutConfig,
  Stats,
  SwitchOutcome,
  SyncConfig,
  SyncOutcome,
  SyncPingResult,
  ThemeParams,
  TrendBucket,
  TrendPoint,
  WallpaperEntry,
  WeeklyTokenBucket,
} from "./types";

export async function fetchStats(
  fromMs: number,
  toMs: number
): Promise<Stats> {
  return invoke<Stats>("get_stats", {
    req: { from_ms: fromMs, to_ms: toMs },
  });
}

export async function fetchModels(): Promise<ModelInfo[]> {
  return invoke<ModelInfo[]>("list_models");
}

export async function fetchPricing(): Promise<PricingConfig> {
  return invoke<PricingConfig>("get_pricing");
}

export async function savePricing(config: PricingConfig): Promise<void> {
  await invoke("set_pricing", { config });
}

/** 保存货币偏好，同步给后端（菜单栏标题随之刷新）。
 *  币种由语言决定（中文=人民币/英文=美元），语言切换时 App 统一下发；
 *  价格表页的临时切换口径也走这里让菜单栏跟随。 */
export async function saveCurrency(currency: Currency): Promise<void> {
  await invoke("set_currency", { currency });
}

// ===== 币种来源设置（主窗口设置页；Rust 侧 ~/.agenthud/currency.json）=====

/** 读取币种设置（mode 三态 + 生效币种）。面板启动对齐与主窗口设置页用；
 *  读不到（异常）由调用方按 follow 兜底。 */
export async function getCurrencySetting(): Promise<CurrencySetting> {
  return invoke<CurrencySetting>("get_currency_setting");
}

/** 设置币种来源（follow / cny / usd）：后端落盘 + 广播 zbar://currency-changed
 *  （面板与各主窗口页跟随）+ 刷新菜单栏标题。返回落定后的设置。 */
export async function setCurrencyMode(
  mode: CurrencyMode
): Promise<CurrencySetting> {
  return invoke<CurrencySetting>("set_currency_mode", { mode });
}

// ===== 应用级设置（Rust 侧 ~/.agenthud/app-settings.json）=====

/** 读取应用设置（自动捕获开关等；文件缺失/损坏由后端回退默认值） */
export async function getAppSettings(): Promise<AppSettings> {
  return invoke<AppSettings>("get_app_settings");
}

/** 写自动捕获开关（读-改-写在后端完成）。返回落定后的完整设置。 */
export async function setAutoCapture(enabled: boolean): Promise<AppSettings> {
  return invoke<AppSettings>("set_auto_capture", { enabled });
}

/** 对比内置参考表（编译期嵌入，无网络请求）与用户当前配置，返回差异（不修改任何文件） */
export async function checkPricingUpdates(): Promise<PricingDiff> {
  return invoke<PricingDiff>("check_pricing_updates");
}

/** 把用户勾选的价格项合并进 pricing 并保存 */
export async function applyPricingUpdates(
  items: ApplyPriceItem[]
): Promise<PricingConfig> {
  return invoke<PricingConfig>("apply_pricing_updates", { items });
}

// ===== 网络代理（models.dev 价格同步与汇率更新共用）=====

/** 读取网络代理配置（proxy 为空 = 直连） */
export async function getProxyConfig(): Promise<ProxyConfig> {
  return invoke<ProxyConfig>("get_proxy_config");
}

/** 保存网络代理配置（仅持久化，代理是否可用以实际联网时的报错为准） */
export async function setProxyConfig(config: ProxyConfig): Promise<void> {
  await invoke("set_proxy_config", { proxy: config.proxy });
}

/** 从 models.dev 在线同步官方厂商价格并返回差异（网络失败自动降级本地缓存） */
export async function syncModelsdevPricing(): Promise<ModelsdevSyncResult> {
  return invoke<ModelsdevSyncResult>("sync_modelsdev_pricing");
}

export async function fetchQuota(): Promise<QuotaResult> {
  return invoke<QuotaResult>("fetch_quota");
}

/** 读取全局快捷键配置 */
export async function getShortcutConfig(): Promise<ShortcutConfig> {
  return invoke<ShortcutConfig>("get_shortcut_config");
}

/** 保存并立即应用快捷键（失败抛错，前端提示用户改键） */
export async function setShortcutConfig(
  config: ShortcutConfig
): Promise<void> {
  await invoke("set_shortcut_config", { config });
}

export async function fetchTrend(
  fromMs: number,
  toMs: number,
  bucket: TrendBucket
): Promise<TrendPoint[]> {
  return invoke<TrendPoint[]>("get_trend", {
    req: { from_ms: fromMs, to_ms: toMs, bucket },
  });
}

/** 主窗口用量报告：单次 IPC 获取本期/上期本机来源缓存命中率汇总。 */
export async function fetchReportCacheComparison(
  req: ReportCacheComparisonRequest
): Promise<CacheHitComparison> {
  return invoke<CacheHitComparison>("get_report_cache_comparison", { req });
}

export async function computeCost(
  fromMs: number,
  toMs: number
): Promise<CostResult> {
  return invoke<CostResult>("compute_cost", {
    req: { from_ms: fromMs, to_ms: toMs },
  });
}

/** 把报告保存为 .md 文件并在文件管理器打开所在目录 */
export async function saveReport(
  content: string,
  filename: string
): Promise<string> {
  return invoke<string>("save_report", { content, filename });
}

// ===== 多设备同步 =====

export class SyncConfigCorruptError extends Error {
  override toString(): string {
    return this.message;
  }
}

export async function getSyncConfig(): Promise<SyncConfig> {
  try {
    return await invoke<SyncConfig>("get_sync_config");
  } catch (error) {
    if (
      typeof error === "object" &&
      error !== null &&
      "corruptConfig" in error &&
      typeof error.corruptConfig === "string"
    ) {
      throw new SyncConfigCorruptError(error.corruptConfig);
    }
    throw error;
  }
}

export async function recoverSyncConfig(): Promise<boolean> {
  const recovered = await invoke<boolean>("recover_sync_config");
  broadcastSyncConfigChanged();
  return recovered;
}

export async function setSyncConfig(config: SyncConfig): Promise<void> {
  await invoke("set_sync_config", { config });
  broadcastSyncConfigChanged();
}

export async function registerDevice(
  req: RegisterRequest
): Promise<SyncConfig> {
  const config = await invoke<SyncConfig>("register_device", { req });
  broadcastSyncConfigChanged();
  return config;
}

export async function syncNow(): Promise<SyncOutcome> {
  return invoke<SyncOutcome>("sync_now");
}

export async function disconnectDevice(): Promise<void> {
  await invoke("disconnect_device");
  broadcastSyncConfigChanged();
}

export async function remoteUsage(
  fromMs: number,
  toMs: number,
  bucket: TrendBucket,
  options: {
    excludeDevice?: string;
    devices?: string;
    /** 数据来源筛选：服务端来源名（"zcode" | "codex" | "claude" ∪ 本地上传型
     *  "kimi" | "dsh" | "opencode" | "minimaxcode"），空串 = 全部。注意是来源名
     *  不是 UI 侧 AgentId——OpenCode 面板 id 是 opencodego、MiniMax Code 是
     *  minimax，这里要传 "opencode" / "minimaxcode"。 */
    source?: string;
    /** Ask compatible servers to clip hourly trend buckets to the query edges. */
    exactTrend?: boolean;
  } = {}
): Promise<RemoteUsage> {
  return invoke<RemoteUsage>("remote_usage", {
    ...(options.exactTrend ? { exactTrend: true } : {}),
    req: {
      from_ms: fromMs,
      to_ms: toMs,
      bucket,
      exclude_device: options.excludeDevice ?? "",
      devices: options.devices ?? "",
      source: options.source ?? "",
    },
  });
}

export async function fetchCombinedUsage(
  source: string,
  deviceId: string,
  windows: [number, number][],
): Promise<{ chunks: RemoteUsage[]; pending_incomplete: boolean; cloud_chunk_count?: number; last_sync_at?: number }> {
  return invoke("get_combined_usage", { source, deviceId, windows });
}

/** 拉取远端额度快照（带 device_id）。options 同 remoteUsage。 */
export async function remoteSnapshots(
  fromMs: number,
  toMs: number,
  options: { excludeDevice?: string; devices?: string } = {}
): Promise<RemoteSnapshot[]> {
  return invoke<RemoteSnapshot[]>("remote_snapshots", {
    req: {
      from_ms: fromMs,
      to_ms: toMs,
      exclude_device: options.excludeDevice ?? "",
      devices: options.devices ?? "",
    },
  });
}

/** Query a single enabled CLI subscription. History remains the source of displayed readings. */
export function refreshCliQuota(source: "codex" | "claude" | "kimi"): Promise<boolean> {
  return invoke<boolean>("refresh_cli_quota", { source });
}

export function getAgentQuotaPeriods() {
  return invoke<Record<AgentQuotaSnapshot["source"], string | null> & {
    codex_forecast_suspended: boolean;
    providers?: Record<string, string | null>;
  }>("get_agent_quota_periods");
}

/** 读取当前登录的本机额度快照。 */
export async function getAgentQuotaHistory(
  fromMs: number,
  toMs: number,
  mode: "all" | "latestPerSource" = "all",
  source?: AgentQuotaSnapshot["source"]
): Promise<AgentQuotaSnapshot[]> {
  return invoke<AgentQuotaSnapshot[]>("get_agent_quota_history", {
    req: { from_ms: fromMs, to_ms: toMs, latest_per_source: mode === "latestPerSource", source },
  });
}

/** 读取 provider 通道额度快照历史（凭证型 provider，每条凭证一条
 *  快照按已核对的凭证周期区分；纯本地历史读取，不发 HTTP）。主窗口额度驾驶舱页用。 */
export async function getProviderQuotaHistory(
  fromMs: number,
  toMs: number
): Promise<ProviderQuotaHistorySnapshot[]> {
  return invoke<ProviderQuotaHistorySnapshot[]>("get_provider_quota_history", {
    req: { from_ms: fromMs, to_ms: toMs },
  });
}

/** HUD 详情卡 24h 柱状图的单小时桶（输入/输出/缓存三段堆叠）。 */
export interface AgentTokenBucket {
  label: string;
  tokens: number;
  requests: number;
  inputTokens: number;
  outputTokens: number;
  cacheTokens: number;
}

/** HUD 详情卡 Token 汇总（今日 + 最近 24h + 小时分布）。 */
export interface AgentTokenSummary {
  todayTokens: number;
  todayRequests: number;
  dayTokens: number;
  dayRequests: number;
  /** 全时段累计（全部设备口径，Cursor 无明细恒 0） */
  totalTokens: number;
  totalRequests: number;
  /** true = 已并入同步服务上的其他设备（全部设备口径）；false = 仅本机 */
  allDevices: boolean;
  buckets: AgentTokenBucket[];
}

/** 按 Agent 汇总今日/24h token（HUD 点击条目时按需查询）。
 *  同步可用时后端会并入其他设备（排除本机防双计）。 */
export async function getAgentTokenSummary(
  source: string
): Promise<AgentTokenSummary> {
  return invoke<AgentTokenSummary>("get_agent_token_summary", { source });
}

/** 把主面板的 agent 展示开关镜像到 Rust 侧（ZCode 注入额度过滤用）。 */
export async function syncAgentVisibility(
  visibility: Record<string, boolean>
): Promise<void> {
  return invoke("save_agent_visibility", { visibility });
}

/** 拉取远端 Codex / Claude / Cursor 额度快照（带 device_id）。 */
export async function remoteAgentQuotaSnapshots(
  fromMs: number,
  toMs: number,
  options: {
    source?: string;
    excludeDevice?: string;
    devices?: string;
  } = {}
): Promise<RemoteAgentQuotaSnapshot[]> {
  return invoke<RemoteAgentQuotaSnapshot[]>("remote_agent_quota_snapshots", {
    req: {
      from_ms: fromMs,
      to_ms: toMs,
      source: options.source ?? "",
      exclude_device: options.excludeDevice ?? "",
      devices: options.devices ?? "",
    },
  });
}

export async function listRemoteDevices(): Promise<DeviceInfo[]> {
  return invoke<DeviceInfo[]>("list_remote_devices");
}

/** 探测同步服务端连通性（无鉴权 GET /health，超时 connect 2s / 总 5s）：
 *  未注册返回 status=disabled，不报错 */
export async function pingSyncServer(): Promise<SyncPingResult> {
  return invoke<SyncPingResult>("ping_sync_server");
}

/** 设备筛选下拉的远端设备列表（纯函数）：排除本机 + 过滤零记录设备。
 *  注册后从未上报用量的设备在筛选下拉里是噪音；但 SyncPanel 的设备管理
 *  列表（撤销/改名/合并）必须能看到零记录设备才能管理它——那条路径不要
 *  复用本函数。StatsPanel / ComparePanel / ReportPanel 三处筛选下拉共用，
 *  保持过滤口径一致。 */
export function selectableRemoteDevices(
  devices: DeviceInfo[],
  localDeviceId?: string,
): DeviceInfo[] {
  return devices.filter(
    (d) => d.device_id !== localDeviceId && (d.record_count ?? 0) > 0,
  );
}

/** 服务端出现过的 source 清单（去重）。用于「其他设备上传过某来源就显示
 *  对应 tab」——本机没装该 CLI 时也能看到别的设备的用量。
 *  未启用同步 / 服务器不可达时返回空数组（不报错）。 */
export async function remoteSourcePresence(): Promise<string[]> {
  return invoke<string[]>("remote_source_presence");
}

export async function getCleanupStatus(): Promise<CleanupStatus> {
  return invoke<CleanupStatus>("get_cleanup_status");
}

export async function cleanupServer(
  masterToken: string,
  action: "device" | "before" | "all" | "reset",
  deviceId?: string,
  days?: number
): Promise<CleanupResult> {
  const result = await invoke<CleanupResult>("cleanup_server", {
    req: {
      master_token: masterToken,
      action,
      device_id: deviceId ?? "",
      days: days ?? 0,
    },
  });
  broadcastSyncConfigChanged();
  return result;
}

export async function mergeDevices(
  masterToken: string,
  sourceDeviceId: string,
  targetDeviceId: string
): Promise<MergeResult> {
  const result = await invoke<MergeResult>("merge_devices", {
    req: {
      master_token: masterToken,
      source_device_id: sourceDeviceId,
      target_device_id: targetDeviceId,
    },
  });
  broadcastSyncConfigChanged();
  return result;
}

export async function renameDevice(
  masterToken: string,
  deviceId: string,
  deviceName: string
): Promise<RenameResult> {
  const result = await invoke<RenameResult>("rename_device", {
    req: {
      master_token: masterToken,
      device_id: deviceId,
      device_name: deviceName,
    },
  });
  broadcastSyncConfigChanged();
  return result;
}

export async function setAutoCleanup(
  masterToken: string,
  autoEnabled: boolean,
  autoDays: number
): Promise<AutoCleanupConfig> {
  return invoke<AutoCleanupConfig>("set_auto_cleanup", {
    req: {
      master_token: masterToken,
      auto_enabled: autoEnabled,
      auto_days: autoDays,
    },
  });
}

export async function pendingUploadCount(): Promise<number> {
  return invoke<number>("pending_upload_count");
}

// ===== 窗口置顶常驻（仅 Windows 有意义）=====

/** 读取窗口置顶状态 */
export async function fetchPin(): Promise<boolean> {
  return invoke<boolean>("get_pin");
}

/** 设置窗口置顶状态并立即应用到原生窗口 */
export async function setPin(enabled: boolean): Promise<void> {
  await invoke("set_pin", { enabled });
}

/** 设置面板粘滞标志：true 时失焦不自动隐藏（皮肤页等跨窗口协作场景临时驻留，
 *  仅存内存不持久化，与置顶常驻 pin 逻辑互不影响） */
export async function setPanelSticky(sticky: boolean): Promise<void> {
  await invoke("set_panel_sticky", { sticky });
}

// ===== 悬浮窗启用开关（panel 窗口按需建/销毁）=====

/** 读取悬浮窗启用状态（~/.agenthud/panel.json，缺省 true） */
export async function getPanelEnabled(): Promise<boolean> {
  return invoke<boolean>("get_panel_enabled");
}

/** 设置悬浮窗启用状态并立即应用：true 由 Rust 侧现场建窗并显示聚焦；
 *  false 销毁 panel 窗口释放 WebView 渲染进程（托盘左键 / 快捷键 / 托盘
 *  菜单「打开悬浮窗」随时可作为重开入口）。失败 reject，调用方提示 */
export async function setPanelEnabled(enabled: boolean): Promise<void> {
  await invoke("set_panel_enabled", { enabled });
}

/** 打开灵动岛设置窗口：窗口已存在则显示并聚焦，不存在则由 Rust 侧创建。
 *  灵动岛开启鼠标穿透或被隐藏时，这是设置窗的常驻重开入口（主窗口设置页）。 */
export async function openIslandSettings(): Promise<void> {
  await invoke("open_island_settings_window");
}

/** 打开主窗口（Dashboard 管理/分析大窗）：窗口已存在则显示并聚焦，
 *  不存在则由 Rust 侧 main_window.rs 建窗（1100×720 普通系统窗）。
 *  省内存改造后主窗口"关闭即销毁"，每次冷开多几百 ms；建窗失败时 reject，
 *  调用方自行决定是否提示（面板侧静默，不打断交互）。
 *  page（可选）：Dashboard 侧栏页 id（"overview" | "logs" | "compare" |
 *  "pricing"，窄窗二期减负后面板价格入口传 "pricing" 直达主窗口定价页）。
 *  合法时开窗/聚焦后由 Rust 侧 emit zbar://dashboard-navigate 跳页
 *  （DashboardApp.tsx 监听；冷建时由 takePendingDashboardPage 补发，
 *  见该函数注释）；缺省/非法只开窗不导航。 */
export async function openMainWindow(page?: string): Promise<void> {
  await invoke("open_main_window", { page: page ?? null });
}

/** 主窗口挂载完成后取走冷建时暂存的跳页意图（None = 无待补发）。
 *  只应由 dashboard.html 的 DashboardApp 调用一次：Rust 侧原子取出并
 *  清空，重复调用恒为 None。 */
export async function takePendingDashboardPage(): Promise<unknown> {
  return invoke("take_pending_dashboard_page");
}

// ===== 周额度追踪 / 对比页 =====

/** 读取额度快照历史（按 ts 升序）。默认当前账号视角；all=true 返回
 *  全部账号的本机快照（各账号今日增量的多端合并计算用）；fromMs 非空时
 *  只返回该时刻之后的快照（避免 90 天全量过 IPC） */
export async function getQuotaHistory(
  all = false,
  fromMs?: number
): Promise<QuotaSnapshot[]> {
  return invoke<QuotaSnapshot[]>("get_quota_history", {
    all,
    fromMs,
  });
}

/** 今日增量：[增量百分比, 今日采样数] */
export async function getTodayDelta(): Promise<[number, number]> {
  return invoke<[number, number]>("get_today_delta");
}

/** 清空额度快照历史 */
export async function clearQuotaHistory(): Promise<void> {
  await invoke("clear_quota_history");
}

/**
 * 对比页本地取数的**后端来源名**（get_compare_tokens_for_agent 的 source 参数）。
 *
 * 注意与 UI 侧 AgentId 是两个域：OpenCode 的面板 id / 颜色 / 可见性键是
 * `opencodego`，MiniMax Code 的是 `minimax`，而后端来源名固定是 `opencode` /
 * `minimaxcode`（Rust 侧 local_agents，lib.rs 按来源字符串分发）——传成 UI id
 * 会拿到「未知的对比 Agent」错误。其余 agent 两个域同字面，故只有这两个
 * 需要调用方显式映射（见 ComparePanel.LOCAL_COMPARE_SOURCE）。
 */
export type CompareTokenSource =
  | "zai"
  | "codex"
  | "claude"
  | "cursor"
  | "kimi"
  | "copilot"
  | "gemini"
  | "dsh"
  | "opencode"
  | "minimaxcode";

/** 对比页：按指定 Agent 和周期聚合 Token
 *  （支持 zai/codex/claude/cursor ∪ 注册表内本地读取型
 *  kimi/dsh/opencode/minimaxcode） */
export async function getCompareTokensForAgent(
  source: CompareTokenSource,
  periods: [number, number][]
): Promise<WeeklyTokenBucket[]> {
  return invoke<WeeklyTokenBucket[]>("get_compare_tokens_for_agent", {
    source,
    periods,
  });
}

// ===== Cursor 用量统计 =====

/** 拉取 Cursor 用量快照（套餐额度 + events 明细） */
export async function fetchCursorUsage(
  fromMs: number,
  toMs: number
): Promise<CursorSnapshot> {
  return invoke<CursorSnapshot>("get_cursor_usage", {
    req: { from_ms: fromMs, to_ms: toMs },
  });
}

/** Refresh the plan only. The cockpit reads the verified sample from history. */
export function refreshCursorQuota(): Promise<boolean> {
  return invoke<boolean>("refresh_cursor_quota");
}

export function fetchCursorUsageEvents(fromMs: number, toMs: number) {
  return invoke<CursorEventUsage>("get_cursor_usage_events", {
    req: { from_ms: fromMs, to_ms: toMs },
  });
}

export function getCursorUsagePeriod() {
  return invoke<string | null>("get_cursor_usage_period");
}

/** 仅返回本地汇率。完整配置可能含手动登录凭证，留给设置页读写。 */
export function loadFxRate(): Promise<number> {
  return invoke<number>("load_fx_rate");
}

/** 读取 Cursor 配置 */
export async function getCursorConfig(): Promise<CursorConfig> {
  return invoke<CursorConfig>("get_cursor_config");
}

/** 保存 Cursor 配置 */
export async function setCursorConfig(config: CursorConfig): Promise<void> {
  await invoke("set_cursor_config", { config });
}

/** 立即联网获取最新 USD→CNY 汇率（多源容错）并写入后端配置，返回 [汇率, 来源名] */
export async function fetchFxRate(): Promise<[number, string]> {
  return invoke<[number, string]>("fetch_fx_rate");
}

// ===== Codex 用量统计 =====

export function getCodexQuotaAnalysis(): Promise<CodexQuotaAnalysis | null> {
  return invoke<CodexQuotaAnalysis | null>("get_codex_quota_analysis");
}

/** Reports and hidden quota cards can read the local ledger without fetching plan limits. */
interface CliUsageOptions {
  usageOnly?: boolean;
}

/** 拉取 Codex 用量快照（stats + trend + 速率限制）。
 *  没有本地会话时可独立显示已确认的实时订阅额度。 */
export async function fetchCodexUsage(
  fromMs: number,
  toMs: number,
  bucket: TrendBucket,
  { withModes = false, usageOnly = false }: CliUsageOptions & { withModes?: boolean } = {},
): Promise<CodexSnapshot> {
  return invoke<CodexSnapshot>("get_codex_usage", {
    req: { from_ms: fromMs, to_ms: toMs, bucket, with_modes: withModes, usage_only: usageOnly },
  });
}

// ===== Claude 用量统计 =====

/** 拉取 Claude 用量快照（stats + trend + 订阅额度）。
 *  Claude Code 未安装 / 无会话目录时后端返回 Err（中文提示），调用方需容错。 */
export async function fetchClaudeUsage(
  fromMs: number,
  toMs: number,
  bucket: TrendBucket,
  { usageOnly = false }: CliUsageOptions = {},
): Promise<ClaudeSnapshot> {
  return invoke<ClaudeSnapshot>("get_claude_usage", {
    req: { from_ms: fromMs, to_ms: toMs, bucket, usage_only: usageOnly },
  });
}

// ===== DSH（DeepSeek Harness）用量统计 =====

/** 拉取 DSH 用量快照（stats + trend；本地采集型无订阅额度窗口）。
 *  入参字段名固定 snake_case（from_ms/to_ms），不能靠 camelCase 转换。
 *  未安装 / 无 ~/.dsh 会话目录时后端返回 Err（中文提示），调用方需容错。 */
export async function fetchDshUsage(
  fromMs: number,
  toMs: number,
  bucket: TrendBucket
): Promise<DshSnapshot> {
  return invoke<DshSnapshot>("get_dsh_usage", {
    req: { from_ms: fromMs, to_ms: toMs, bucket },
  });
}

/** User-initiated read of the local CLI account, separate from session history. */
export function fetchCopilotQuota() {
  return invoke<CopilotQuota>("get_copilot_quota");
}

/** Recheck a displayed quota without starting the CLI or accessing the keychain. */
export function getCopilotQuotaPeriod() {
  return invoke<string | null>("get_copilot_quota_period");
}

/** Local Copilot CLI session accounting only. No quota or remote endpoint. */
export async function fetchCopilotUsage(
  fromMs: number,
  toMs: number,
  bucket: TrendBucket
): Promise<LocalUsageSnapshot> {
  return invoke<LocalUsageSnapshot>("get_copilot_usage", {
    req: { from_ms: fromMs, to_ms: toMs, bucket },
  });
}

export async function fetchGeminiUsage(
  fromMs: number,
  toMs: number,
  bucket: TrendBucket
): Promise<LocalUsageSnapshot> {
  return invoke<LocalUsageSnapshot>("get_gemini_usage", {
    req: { from_ms: fromMs, to_ms: toMs, bucket },
  });
}

// ===== OpenCode（本地读取型）用量统计 =====

/** 拉取 OpenCode 用量快照（stats + trend；本地 opencode.db 导入库，无额度字段）。
 *  agentId 仍是既有的 `opencodego`（显示名 OpenCode）——命令名里的 opencode
 *  只是模块命名；Go 套餐额度是并列的另一条来源，走 get_provider_quota("opencodego")。
 *  入参字段名固定 snake_case（from_ms/to_ms），不能靠 camelCase 转换。
 *  未安装 OpenCode / 本地库无可用数据时后端返回 Err（中文提示），调用方需容错。 */
export async function fetchOpencodeUsage(
  fromMs: number,
  toMs: number,
  bucket: TrendBucket
): Promise<OpencodeSnapshot> {
  return invoke<OpencodeSnapshot>("get_opencode_usage", {
    req: { from_ms: fromMs, to_ms: toMs, bucket },
  });
}

// ===== MiniMax Code（本地读取型）用量统计 =====

/** 拉取 MiniMax Code 用量快照（stats + trend；本地 ~/.minimax 库，无额度字段），
 *  载荷形状与 get_opencode_usage 完全一致，故复用同一套类型与面板。
 *  provider 仍是既有的 `minimax`（显示名 MiniMax Code）——命令名里的
 *  minimaxcode 是**后端来源名**；套餐额度是并列的另一条来源，走
 *  get_provider_quota("minimax")（UI 侧 agent id 域）。
 *  入参字段名固定 snake_case（from_ms/to_ms），不能靠 camelCase 转换。
 *  未安装 MiniMax Code / 本地库无可用数据时后端返回 Err（中文提示），调用方需容错。 */
export async function fetchMinimaxcodeUsage(
  fromMs: number,
  toMs: number,
  bucket: TrendBucket
): Promise<MinimaxcodeSnapshot> {
  return invoke<MinimaxcodeSnapshot>("get_minimaxcode_usage", {
    req: { from_ms: fromMs, to_ms: toMs, bucket },
  });
}

// ===== Kimi 用量统计 =====

/** 拉取 Kimi 用量快照（stats + trend + 订阅额度）。
 *  Kimi Code 未安装 / 无会话目录时后端返回 Err（中文提示），调用方需容错。 */
export async function fetchKimiUsage(
  fromMs: number,
  toMs: number,
  bucket: TrendBucket,
  { usageOnly = false }: CliUsageOptions = {},
): Promise<KimiSnapshot> {
  return invoke<KimiSnapshot>("get_kimi_usage", {
    req: { from_ms: fromMs, to_ms: toMs, bucket, usage_only: usageOnly },
  });
}

// ===== 请求日志（主窗口「请求日志」页）=====

/** 拉取请求日志分页（7 个本地来源合并后按时间倒序；page 从 0 开始）。
 *  options.agent 传**后端来源名**（RequestLogSource，不传 = 全部 7 源）；
 *  options.model 传模型 id 精确筛选（不传 = 不筛）；
 *  options.scope 传数据范围（缺省 local；"all" 时后端并入远端其他设备明细，
 *  远端不可达 / 未启用同步 / 旧服务端 404 时降级为纯本机并在 failed_sources
 *  里给 "remote" 弱提示，不报错）；
 *  options.device 传具体远端设备 id（非空时优先于本机一路：后端跳过本机
 *  来源、远端只查该设备，行与汇总都只来自它；远端失败同样给 "remote"）。
 *  导入库不存在（未安装 / 未用过）按 0 条返回，不报错。 */
export async function getRequestLogs(
  fromMs: number,
  toMs: number,
  page: number,
  pageSize: number,
  options: {
    agent?: RequestLogSource;
    model?: string;
    scope?: RequestLogScope;
    device?: string;
  } = {}
): Promise<RequestLogsPage> {
  return invoke<RequestLogsPage>("get_request_logs", {
    agent: options.agent ?? null,
    model: options.model ?? null,
    fromMs,
    toMs,
    page,
    pageSize,
    scope: options.scope ?? null,
    device: options.device ?? null,
  });
}

/** 拉取请求日志的模型筛选清单（区间内出现过的模型 + 请求条数，上限 100，
 *  按条数降序）。options.agent 同 getRequestLogs；options.scope 同上（"all"
 *  时并入远端模型分组，远端失败静默跳过，清单只影响下拉选项）。 */
export async function getRequestLogModels(
  fromMs: number,
  toMs: number,
  options: { agent?: RequestLogSource; scope?: RequestLogScope } = {}
): Promise<RequestLogModelCount[]> {
  return invoke<RequestLogModelCount[]>("get_request_log_models", {
    agent: options.agent ?? null,
    fromMs,
    toMs,
    scope: options.scope ?? null,
  });
}

export function getTaskRequestLog(
  source: "codex" | "claude",
  rowKey: string,
  startedAt: number,
  sessionId: string,
): Promise<RequestLogRow | null> {
  return invoke("get_task_request_log", { source, rowKey, startedAt, sessionId });
}

/** 请求详情「等价花费」：同样一组 token 在指定参考模型上各要多少钱。
 *  `modelIds` 由调用方决定（日志页默认给当前范围内最常用的模型，用户也可改选）；
 *  参考价取自**编译期内置表**，与用户本地价格表无关；内置表里没有的 id 会被
 *  后端跳过（返回里就没有它，界面据此不渲染该行）。 */
export async function getEquivalentCosts(
  row: RequestLogRow,
  modelIds: string[]
): Promise<EquivalentCost[]> {
  return invoke<EquivalentCost[]>("get_equivalent_costs", {
    source: row.source,
    modelIds,
    inputTokens: row.input_tokens,
    outputTokens: row.output_tokens,
    cacheReadTokens: row.cache_read_tokens,
    cacheWriteTokens: row.cache_write_tokens,
    totalTokens: row.total_tokens,
  });
}

/** 参考价表（「等价花费」的模型选择器用）：编译期快照 + models.dev 在线缓存 +
 *  本地价格表合并后的结果，按输入价降序。`fetched_at` 说明数据新鲜度
 *  （null = 从未联网同步成功，当前只有内置快照）。在线缓存由后端每天后台刷新，
 *  新模型发布后无需更新应用即可出现在选择器里。 */
export async function getReferenceTable(): Promise<ReferenceTable> {
  return invoke<ReferenceTable>("get_reference_models");
}

// ===== 会话页（实时会话账本 + 上下文健康）=====

/** 实时会话账本：近 windowHours 小时内出现过的会话（按最近活动倒序）。
 *  单个会话的累计值覆盖整个窗口；state 只表示「最近 3 分钟内有请求」。
 *  windowHours 缺省 / 非法由后端夹到 1~72，默认 6。 */
export async function getLiveSessions(
  windowHours?: number,
  includeTasks = false,
  today = false,
  includePoints = true,
  previous?: SessionFeed,
): Promise<SessionFeed> {
  const next = await invoke<SessionFeed>("get_live_sessions", {
    includePoints,
    knownVersions: today ? null : previous?.versions ?? [],
    includeTasks,
    today,
    windowHours: windowHours ?? null,
  });
  return mergeSessionFeed(next, previous);
}

/** versions 给出完整顺序，sessions 仅含未命中项。老版本后端直接返回全量。 */
export function mergeSessionFeed(next: SessionFeed, previous?: SessionFeed): SessionFeed {
  if (!next.versions) return next;
  const prior = previous?.versions;
  if (previous && prior && !next.sessions.length && prior.length === next.versions.length &&
      next.versions.every((version, i) => version === prior[i])) {
    return { ...next, sessions: previous.sessions };
  }
  const known = new Map(prior?.map((version, i) => [version, previous!.sessions[i]]));
  let offset = 0;
  const sessions = next.versions.map(version => {
    const row = known.get(version) ?? next.sessions[offset++];
    if (!row) throw new Error("Incomplete session update");
    return row;
  });
  if (offset !== next.sessions.length) throw new Error("Unexpected session update");
  return { ...next, sessions };
}

export function getSessionTools(
  source: string, sessionId: string, windowHours: number, generatedAt: number, today = false
): Promise<SessionToolFeed> {
  return invoke<SessionToolFeed>("get_session_tools", { source, sessionId, windowHours, generatedAt, today });
}

// ===== 多智谱账号切换 =====

/** 账号快照列表 + 实时解密推断的当前登录账号 */
export async function listAccounts(): Promise<AccountsState> {
  return invoke<AccountsState>("list_accounts");
}

/** 捕获当前 ZCode 登录为快照（同账号重复捕获为更新） */
export async function captureAccount(): Promise<CaptureOutcome> {
  return invoke<CaptureOutcome>("capture_account");
}

/** 切换登录账号（备份 → 退出 ZCode → 写回凭证 → 重启；失败自动回滚）。
 *  expectFingerprint：无人值守自动切换传触发时观察到的当前登录指纹，
 *  后端持锁后现场不符则取消（防排队期间用户手动切换被覆盖）；手动切换不传。 */
export async function switchAccount(
  id: string,
  expectFingerprint?: string
): Promise<SwitchOutcome> {
  return invoke<SwitchOutcome>("switch_account", {
    id,
    expectFingerprint: expectFingerprint ?? null,
  });
}

/** 删除账号快照（仅删本应用保存的快照，不影响 ZCode 当前登录） */
export async function removeAccount(id: string): Promise<void> {
  await invoke("remove_account", { id });
}

/** 重命名账号快照（上限 32 字，后端再截断兜底） */
export async function renameAccount(
  id: string,
  name: string
): Promise<AccountMeta> {
  return invoke<AccountMeta>("rename_account", { id, name });
}

/** 查询全部账号快照各自的订阅额度（凭证取自快照，与当前登录无关；
 *  查询成功会写带账号指纹的历史采样，作为各账号今日增量的数据源） */
export async function accountQuotas(): Promise<AccountQuotaEntry[]> {
  return invoke<AccountQuotaEntry[]>("account_quotas");
}

/** 各 Agent 源本地凭证静态概览（只读元信息：源 id / 账号标识 / 凭证类型 /
 *  文件路径与修改时间；后端保证不返回任何凭证明文，也不做主动联网校验） */
export async function fetchCredentialOverview(): Promise<
  CredentialSourceOverview[]
> {
  return invoke<CredentialSourceOverview[]>("fetch_credential_overview");
}

/** 发系统通知（额度满自动切换的结果提醒）：macOS osascript / Windows toast，
 *  Rust 侧失败静默，通知不是关键路径 */
export async function showNotification(
  title: string,
  body: string
): Promise<void> {
  await invoke("show_notification", { title, body });
}

// ===== Agent 桌面动态壁纸 =====
// invoke 参数名固定 appId/srcPath/params（camelCase 序列化），与 Rust 侧约定一致；
// 安装/还原的实时进度由 Rust 侧经 "zbar://agent-theme-progress" 事件推送
// （见 ThemePanel 的 listen 订阅），此处接口仅返回最终结果。

/** 查询目标 Agent 应用的动态壁纸安装状态 */
export async function getAgentThemeState(appId: string): Promise<AgentThemeState> {
  return invoke<AgentThemeState>("get_agent_theme_state", { appId });
}

/** 安装（注入）动态壁纸。过程耗时较长，进度经事件推送；失败抛错 */
export async function installAgentTheme(appId: string): Promise<void> {
  await invoke("install_agent_theme", { appId });
}

/** 卸载动态壁纸，用备份还原原版应用。进度经事件推送；失败抛错 */
export async function uninstallAgentTheme(appId: string): Promise<void> {
  await invoke("uninstall_agent_theme", { appId });
}

/** 读取动态壁纸效果参数 */
export async function getAgentThemeParams(appId: string): Promise<ThemeParams> {
  return invoke<ThemeParams>("get_agent_theme_params", { appId });
}

/** 保存动态壁纸效果参数（滑块防抖后整体落盘） */
export async function setAgentThemeParams(
  appId: string,
  params: ThemeParams
): Promise<void> {
  await invoke("set_agent_theme_params", { appId, params });
}

/** 导入壁纸文件（视频或图片）到主题资源目录，返回实际生效的文件名 */
export async function setAgentWallpaper(
  appId: string,
  srcPath: string
): Promise<{ fileName: string }> {
  return invoke<{ fileName: string }>("set_agent_wallpaper", {
    appId,
    srcPath,
  });
}

/** 列出壁纸库全部可选项（内置默认项固定第一，其余按文件名排序） */
export async function listAgentWallpapers(
  appId: string
): Promise<WallpaperEntry[]> {
  return invoke<WallpaperEntry[]>("list_agent_wallpapers", { appId });
}

/** 从壁纸库选中壁纸（热重载约 1 秒生效；path 口径同 WallpaperEntry.path） */
export async function selectAgentWallpaper(
  appId: string,
  path: string
): Promise<void> {
  await invoke("select_agent_wallpaper", { appId, path });
}

/** 设置用户壁纸目录（空串 = 清除；目录不存在时后端报错） */
export async function setAgentWallpaperDir(
  appId: string,
  dir: string
): Promise<void> {
  await invoke("set_agent_wallpaper_dir", { appId, dir });
}

/** 重启 ZCode 桌面应用，让注入的主题资产完全重载（未运行时直接拉起）。
 *  返回是否执行了完整重启（false = 原本未在运行，仅直接启动） */
export async function restartZcode(
  appId: string
): Promise<{ restarted: boolean }> {
  return invoke<{ restarted: boolean }>("restart_zcode", { appId });
}

// ===== 项目 / 会话浏览器 =====
// invoke 参数名统一 camelCase（fromMs/projectKey/pngBytes 等），
// 与 Tauri v2 对 Rust snake_case 命令参数的默认匹配约定一致。

/** 按时间范围聚合项目用量列表（未知项目 key 固定 "__unknown__"） */
export async function getProjects(
  fromMs: number,
  toMs: number
): Promise<ProjectSummary[]> {
  return invoke<ProjectSummary[]>("get_projects", { fromMs, toMs });
}

/** 分页拉取某项目的会话列表。source 传 null 表示不过滤 Agent 来源 */
export async function getProjectSessions(
  projectKey: string,
  fromMs: number,
  toMs: number,
  source: string | null,
  offset: number,
  limit: number
): Promise<SessionsPage> {
  return invoke<SessionsPage>("get_project_sessions", {
    projectKey,
    fromMs,
    toMs,
    source,
    offset,
    limit,
  });
}

// ===== 花费分享卡片 =====

/** 弹系统保存对话框并把 PNG 写盘，返回保存路径；用户取消返回 null */
export async function saveShareImage(
  pngBytes: number[],
  suggestedName: string
): Promise<string | null> {
  return invoke<string | null>("save_share_image", { pngBytes, suggestedName });
}

// ===== 桌面宠物（pet.json/PetConfig 唯一真相源，皮肤页宠物卡读写）=====

/** 读取宠物配置（皮肤页宠物卡初始数据） */
export async function getPetConfig(): Promise<PetConfig> {
  return invoke<PetConfig>("get_pet_config");
}

/**
 * 保存并应用宠物配置（改完即生效）：总开关/形态切换——悬浮窗即时
 * 建窗/关窗并启停独立轮询，注入版经 variables.css 热重载约 1 秒生效
 * （需已安装皮肤）；形象/大小变化即时推送悬浮窗热切换（悬浮窗尺寸由
 * Rust 侧同步调整）。返回收敛后的最终配置。
 */
export async function setPetConfig(config: PetConfig): Promise<PetConfig> {
  return invoke<PetConfig>("set_pet_config", { config });
}

// ===== 会话悬浮窗（session-hud.json/SessionHudConfig，皮肤页读写）=====

/** 读取会话悬浮窗配置（皮肤页卡片初始数据） */
export async function getSessionHudConfig(): Promise<SessionHudConfig> {
  return invoke<SessionHudConfig>("get_session_hud_config");
}

/**
 * 保存并应用会话悬浮窗配置（改完即生效）：开关切换即时建/关窗并启停
 * 会话快照轮询；透明度/显示项/活跃档位变化经 zbar://session-hud-params
 * 热推悬浮窗（档位影响下一轮查询）。返回收敛后的最终配置。
 */
export async function setSessionHudConfig(
  config: SessionHudConfig
): Promise<SessionHudConfig> {
  return invoke<SessionHudConfig>("set_session_hud_config", { config });
}

/**
 * 更新会话悬浮窗字体缩放（悬浮窗设置面板字体滑块专用轻量命令）：只改
 * fontScale 一个字段并落盘 + 热推，不走建/关窗流程。返回收敛后的最终
 * 配置。
 */
export async function setSessionHudFontScale(
  scale: number
): Promise<SessionHudConfig> {
  return invoke<SessionHudConfig>("set_session_hud_font_scale", { scale });
}

// ===== 模型速度统计（model_speed.rs，主面板"速度"tab）=====

/**
 * 查询模型速度统计（按 model_id 分组聚合主库 model_usage）。
 * days：滚动窗口天数；0 = 今日（后端以同一个 now 取本地自然日界到 now，
 * 含两端）。
 */
export async function getModelSpeed(
  days: number,
  scope?: ModelSpeedScope,
  window?: ModelSpeedWindow,
): Promise<ModelSpeedResponse> {
  // 区间参数可选：今日传 (0, scope) 不提供 window，由后端以同一时刻确定
  // 本地日界和 now+1 上界；window 给出时后端按 [fromMs, toMs) 区间查询并
  // 忽略 days（自定义区间及其它预设）。
  return invoke<ModelSpeedResponse>("get_model_speed", {
    days,
    scope,
    fromMs: window?.fromMs,
    toMs: window?.toMs,
  });
}

// ===== 自定义宠物（第三阶段：Petdex 格式导入，Rust pets 模块契约）=====

/**
 * 导入自定义宠物。srcPath 支持三种形态（Petdex 分发以 pet.json +
 * spritesheet 两文件为主，zip 为画廊下载的传输封装）：
 * - .zip 包：包内提取 pet.json（可选）+ spritesheet（必需）；
 * - pet.json：同目录找 spritesheet.webp / .png；
 * - 裸图集（.png / .webp）：默认映射 + 文件名生成。
 * 重复导入同 id 为整体替换；返回清单项（含缩略图）。
 */
export async function importPet(srcPath: string): Promise<CustomPetEntry> {
  return invoke<CustomPetEntry>("import_pet", { srcPath });
}

/** 列出宠物清单（按 id 排序，含 idle 首帧缩略图；内置智谱娘也在其中，
 *  builtin 字段区分内建/自定义分组） */
export async function listCustomPets(): Promise<CustomPetEntry[]> {
  return invoke<CustomPetEntry[]>("list_custom_pets");
}

/**
 * 删除自定义宠物（正在使用的两条管道先回退默认形象——内置智谱娘——
 * 再删除）。内置形象（id=zhipu-z-niang）不可删除，服务端返回中文错误。
 */
export async function deleteCustomPet(id: string): Promise<void> {
  await invoke("delete_custom_pet", { id });
}

// ===== 通用凭证体系（Rust provider_credentials 模块，~/.agenthud/credentials/）=====
// invoke 参数名固定 camelCase，与 Tauri v2 对 Rust snake_case 命令参数的
// 默认匹配约定一致；返回的 CredentialMeta 也是 camelCase（serde rename_all）。

/** 列出某 provider 的全部凭证（元数据 + 掩码，明文 secret 永不下发） */
export async function listProviderCredentials(
  provider: string
): Promise<ProviderCredentialMeta[]> {
  return invoke<ProviderCredentialMeta[]>("list_provider_credentials", {
    provider,
  });
}

/** 添加一条凭证（secret 后端去首尾空白；label 为空时默认「凭证 N」） */
export async function addProviderCredential(
  provider: string,
  label: string,
  kind: CredentialKind,
  secret: string,
  region?: string | null
): Promise<ProviderCredentialMeta> {
  return invoke<ProviderCredentialMeta>("add_provider_credentials", {
    provider,
    label,
    kind,
    secret,
    region: region ?? null,
  });
}

/** 重命名凭证备注（32 字上限，后端再截断兜底）——已由 update 的 label
 *  字段承担，独立封装与后端 command 已删除。 */

/**
 * 更新凭证。字段语义：
 * - label：传值则更新，null 不变；
 * - secret：传非空串则更新，null / 空串不变（编辑时留空占位「不修改」）；
 * - region：传 "cn"/"global" 设置，传空串清除，null 不变。
 */
export async function updateProviderCredential(
  provider: string,
  id: string,
  changes: { label?: string | null; secret?: string | null; region?: string | null }
): Promise<ProviderCredentialMeta> {
  return invoke<ProviderCredentialMeta>("update_provider_credential", {
    provider,
    id,
    label: changes.label ?? null,
    secret: changes.secret ?? null,
    region: changes.region ?? null,
  });
}

/** 删除一条凭证（仅删本应用保存的记录，不动 provider 服务端） */
export async function removeProviderCredential(
  provider: string,
  id: string
): Promise<void> {
  await invoke("remove_provider_credentials", { provider, id });
}

/** 系统凭据库不可用、解密失败及未知版本都应保留原文件，不能提示重置。 */
export function isCredResettableError(message: string): boolean {
  return message.includes("凭证文件解析失败（");
}

/** 重置某 provider 的凭证文件：原子替换为空骨架（持锁执行）。
 *  凭证文件损坏（JSON 解析失败）导致列表读取失败、增删改全废时的自愈
 *  入口，会清除该服务全部已存凭证——前端凭证卡二次确认后才调用。 */
export async function resetProviderCredentials(
  provider: string
): Promise<void> {
  await invoke("reset_provider_credentials", { provider });
}

/** 主窗口启动时一次读取各来源的本地存在状态。 */
export function dashboardPresence(providers: readonly string[]): Promise<Record<string, boolean>> {
  return invoke("dashboard_presence", { providers });
}

export async function hasProviderCredentials(
  provider: string
): Promise<boolean> {
  return invoke<boolean>("has_provider_credentials", { provider });
}

/** 本机是否存有 DSH「DeepSeek 平台账号」登录态（本地 grant，纯文件读）。
 *  App 层 deepseek presence 特判用：无 API Key 但有本地登录态时也要拉取余额。 */
export async function hasDshPlatformGrant(): Promise<boolean> {
  return invoke<boolean>("has_dsh_platform_grant");
}

// ===== 通用 provider 额度查询（Rust provider_quota 模块，余额型 provider）=====

/** 查询某 provider 全部凭证的额度（每条凭证一个条目；单凭证失败以
 *  entry.status/error.message 表达，不整体报错；无凭证 / 未接入返回空数组） */
export async function fetchProviderQuota(
  provider: string
): Promise<ProviderQuotaEntry[]> {
  return invoke<ProviderQuotaEntry[]>("get_provider_quota", { provider });
}

// ===== Kimi OAuth 设备码登录（Rust kimi_oauth 模块，凭证体系用）=====

/** 发起设备码登录：返回 user_code 与验证地址（device_code 留在后端，
 *  前端只持 sessionId）。region 为凭证区域（null = 默认大陆站）。 */
export async function startKimiDeviceAuth(
  region: string | null
): Promise<KimiDeviceAuthInfo> {
  return invoke<KimiDeviceAuthInfo>("start_kimi_device_auth", {
    region: region ?? null,
  });
}

export async function cancelKimiDeviceAuth(sessionId: string): Promise<void> {
  return invoke<void>("cancel_kimi_device_auth", { sessionId });
}

/** 除 pending 和 slow_down 外均为终态，success 时凭证已保存。 */
export async function pollKimiDeviceAuth(
  sessionId: string
): Promise<KimiDevicePollResult> {
  return invoke<KimiDevicePollResult>("poll_kimi_device_auth", { sessionId });
}

// ===== Agent 与 Skill 管理（agent_assets，契约 doc/agent-assets-contract.md）=====
// 返回结构的字段名一律 snake_case（Rust DTO 无 rename_all，serde 原样序列化，
// 与契约 §3/§5/§7/§8 逐字段对应）；invoke 的**命令参数名**在 JS 侧用
// camelCase（Tauri v2 对 Rust snake_case 命令参数的默认映射，与本文件
// projects / pet 等命令的既有约定一致）。命令错误统一为
// `{ code, message, details? }` 对象（契约 §4.3），前端 catch 后按 e.code
// 分支，不能按字符串匹配。

/** 工具 ID（契约 §2.1，固定小写，服务端将来可能新增）。 */
export type AssetTool =
  | "zcode"
  | "codex"
  | "claude"
  | "kimi"
  | "opencode"
  | "dsh"
  | "minimax";

/** 资源类型：子代理 / Skill / 提示词。 */
export type AssetKind = "agent" | "skill" | "prompt";

/** 作用域：用户级 / 项目级。 */
export type AssetScope = "user" | "project";

/** 能力条目状态：verified = 已按实际版本验证；pending = 占位待验证（不可操作）。 */
export type CapabilityStatus = "verified" | "pending";

/**
 * 单个 工具 × 资源类型 × 作用域 的四档能力声明（契约 §5.2）。
 * 依赖关系：installable ⊆ native_exportable ⊆ archivable ⊆ scannable。
 * `status === "pending"` 的条目前端一律不可操作，只显示「待验证」。
 */
export interface CapabilityEntry {
  tool: string;
  display_name: string;
  kind: AssetKind;
  scope: AssetScope;
  scannable: boolean;
  archivable: boolean;
  native_exportable: boolean;
  installable: boolean;
  /** 开放词汇（契约 §2.3），未知值必须容忍 */
  native_format: string;
  status: CapabilityStatus;
  verified_versions: string[];
  notes: string;
}

/** 本地发现的资源（契约 §7.1 DiscoveredAsset）。 */
export interface DiscoveredAsset {
  tool: string;
  kind: AssetKind;
  scope: AssetScope;
  native_id: string;
  native_format: string;
  display_name: string;
  description: string | null;
  entry_path: string;
  warnings: string[];
  source_root: string;
}

/** 文件简要信息（inspect / plan 的 files 条目）。 */
export interface AssetFileBrief {
  path: string;
  size: number;
  executable: boolean;
  binary: boolean;
}

/** 导出计划里的文件条目（不含 size / sha256，打包时由共用层填充）。 */
export interface PlannedFile {
  path: string;
  executable: boolean;
  binary: boolean;
}

/** 解析出的元数据（frontmatter 解析失败时 parsed_ok=false + parse_error）。 */
export interface AssetMetadata {
  name: string | null;
  description: string | null;
  model: string | null;
  tools: string[];
  frontmatter_raw: string | null;
  parsed_ok: boolean;
  parse_error: string | null;
}

/** 敏感字段提示（契约 §9：凭据/私钥类内容只提示，不自动上传）。 */
export interface SensitiveFieldHint {
  file: string;
  field: string;
  reason: string;
}

/** 单资源检查报告（契约 §7.1 InspectionReport）。 */
export interface InspectionReport {
  asset: DiscoveredAsset;
  metadata: AssetMetadata;
  files: AssetFileBrief[];
  sensitive_fields: SensitiveFieldHint[];
  warnings: string[];
  external_references: string[];
}

/** 导出计划（契约 §7.1 ExportPlan）：上传/导出前展示的完整文件清单。 */
export interface ExportPlan {
  tool: string;
  kind: AssetKind;
  native_format: string;
  native_id: string;
  display_name: string;
  description: string | null;
  origin_scope: AssetScope;
  target_versions: string[];
  entry_path: string;
  source_root: string;
  files: PlannedFile[];
  sensitive_fields: SensitiveFieldHint[];
  warnings: string[];
  external_references: string[];
}

/**
 * 手选原生文件/目录导入的单项结果（契约 §7.3 ImportCandidate）。
 * 成功项 importable=true 且 asset/metadata 非空，字段与 inspect 同构；
 * 失败项 importable=false、asset=null，原因在 metadata.parse_error 与 error。
 * 手选导入的 asset.scope 固定为 user。
 */
export interface ImportCandidate {
  tool: string;
  /** 请求的 kind 原文（合法时为 agent/skill） */
  kind: string;
  /** 用户手选路径原文 */
  path: string;
  importable: boolean;
  asset: DiscoveredAsset | null;
  metadata: AssetMetadata | null;
  files: AssetFileBrief[];
  sensitive_fields: SensitiveFieldHint[];
  warnings: string[];
  external_references: string[];
  source_root: string | null;
  /** 不可导入原因（与 metadata.parse_error 同义） */
  error: string | null;
}

/** 清单文件条目（契约 §3.2 ManifestFile）。 */
export interface ManifestFile {
  path: string;
  size: number;
  sha256: string;
  executable: boolean;
  binary: boolean;
}

/** 资源清单（契约 §3.2 AssetManifest）。 */
export interface AssetManifest {
  schema_version: number;
  tool: string;
  kind: AssetKind;
  native_format: string;
  native_id: string;
  display_name: string;
  description: string | null;
  origin_scope: AssetScope;
  target_versions: string[];
  entry_path: string;
  files: ManifestFile[];
}

/** 资源包内的单文件内容（标准 base64，含 padding）。 */
export interface AssetBundleContent {
  path: string;
  content_base64: string;
}

/** 传输信封（契约 §3.1 AssetBundle）：manifest 与 contents 同序一一对应。 */
export interface AssetBundle {
  manifest: AssetManifest;
  manifest_sha256: string;
  bundle_sha256: string;
  contents: AssetBundleContent[];
}

/** 服务端容量限制（契约 §8.1 limits）。 */
export interface ServerAssetLimits {
  max_request_bytes: number;
  max_file_bytes: number;
  max_bundle_bytes: number;
  max_entries_per_bundle: number;
  max_revisions_per_asset: number;
  library_quota_bytes: number;
}

/**
 * 服务端资源库支持状态（命令 agent_assets_server_status 的返回，永不抛错）。
 * supported=false 时 reason 为 CONFIG_MISSING / OLD_SERVER_UNSUPPORTED /
 * NETWORK_ERROR / UNAUTHORIZED；detail 为人读补充。
 */
export interface ServerAssetStatus {
  supported: boolean;
  api_version?: number | null;
  limits?: ServerAssetLimits | null;
  /** 服务端支持的资源类型（旧服务端省略此字段时视为仅支持 agent/skill）。 */
  supported_kinds?: string[] | null;
  /** 服务端是否支持远端删除，缺省时视为不支持。 */
  supports_delete?: boolean;
  reason?: string | null;
  detail?: string | null;
  /** 同步地址为非回环的裸 http://（建议改用 HTTPS）。 */
  insecure_transport: boolean;
}

/** 远端资源元数据（契约 §7.1 RemoteAsset；tool/kind/origin_scope 为小写字符串透传）。 */
export interface RemoteAsset {
  asset_id: string;
  tool: string;
  kind: string;
  native_id: string;
  display_name: string;
  description: string | null;
  origin_scope: string;
  native_format: string;
  latest_version: number;
  latest_bundle_sha256: string;
  latest_manifest_sha256: string;
  total_size: number;
  entry_count: number;
  created_at: number;
  updated_at: number;
  updated_by_device: string;
}

/** 单个版本元数据（契约 §7.1 RemoteRevision）。 */
export interface RemoteRevision {
  asset_id: string;
  version: number;
  bundle_sha256: string;
  manifest_sha256: string;
  total_size: number;
  entry_count: number;
  created_at: number;
  created_by_device: string;
}

/** POST / PUT 的返回（契约 §7.1 RemoteAssetResult）。 */
export interface RemoteAssetResult {
  asset: RemoteAsset;
  revision: RemoteRevision;
  /** 同 client_request_id 幂等重放（未产生新写入） */
  replayed: boolean;
  /** 相同内容去重（未写新版本，返回已有资源） */
  deduplicated: boolean;
}

/** 远端资源分页（GET /agent-assets）。 */
export interface RemoteAssetPage {
  items: RemoteAsset[];
  page: number;
  page_size: number;
  total: number;
}

/** 导出/安装时被跳过的条目（目标路径已存在且未选择覆盖等）。 */
export interface AssetSkippedPath {
  path: string;
  reason: string;
}

/**
 * agent_assets_export_to_disk 返回（契约 §7.2，wire 字段 snake_case）。
 * 下载 = 把资源包原样还原为原生文件/文件包，不改写内容。
 */
export interface DiskExportResult {
  written: string[];
  skipped: AssetSkippedPath[];
  backup_dir: string | null;
  warnings: string[];
}

/** agent_assets_install 返回：写入路径 + 备份 + 目标工具的手动注册步骤（§7.2）。 */
export interface InstallResult {
  installed_paths: string[];
  skipped: AssetSkippedPath[];
  backup_dir: string | null;
  tool_instructions: string | null;
  warnings: string[];
}

/** 统一错误对象的 TS 形状（catch 到的 Tauri 错误；string 形式由 UI 兜底）。 */
export interface AssetErrorInfo {
  code: string;
  message: string;
  details?: Record<string, unknown>;
}

/** 远端列表查询（可选参数；page 从 1 起，pageSize ≤ 100）。 */
export interface RemoteAssetQuery {
  tool?: string;
  kind?: AssetKind;
  scope?: AssetScope;
  q?: string;
  page?: number;
  pageSize?: number;
}

/** 本地能力矩阵（含 DSH / MiniMax 的 pending 占位）。 */
export async function getAgentAssetCapabilities(): Promise<CapabilityEntry[]> {
  return invoke<CapabilityEntry[]>("agent_assets_capabilities");
}

/** 探测服务端资源库支持状态（命令本身不抛错，失败都折成 supported=false）。 */
export async function getAgentAssetServerStatus(): Promise<ServerAssetStatus> {
  return invoke<ServerAssetStatus>("agent_assets_server_status");
}

/** 只读扫描某工具某作用域下的本机资源（project 作用域必须传项目根）。 */
export async function discoverAgentAssets(
  tool: string,
  kind: AssetKind,
  scope: AssetScope,
  projectRoot?: string | null
): Promise<DiscoveredAsset[]> {
  return invoke<DiscoveredAsset[]>("agent_assets_discover", {
    tool,
    kind,
    scope,
    projectRoot: projectRoot ?? null,
  });
}

/** 解析单个资源的元数据与文件清单（frontmatter 失败只降级为 warnings）。 */
export async function inspectAgentAsset(
  tool: string,
  kind: AssetKind,
  scope: AssetScope,
  nativeId: string,
  projectRoot?: string | null
): Promise<InspectionReport> {
  return invoke<InspectionReport>("agent_assets_inspect", {
    tool,
    kind,
    scope,
    nativeId,
    projectRoot: projectRoot ?? null,
  });
}

/**
 * 生成导出计划（只列清单不读内容；上传/导出预览的数据源）。
 * sourceOverride 仅用于手选导入：传 ImportCandidate.source_root 作为显式资源根，
 * 后端会校验解析出的 tool/kind/native_id 与请求参数一致；普通 discover 资源传 null。
 */
export async function planAgentAssetExport(
  tool: string,
  kind: AssetKind,
  scope: AssetScope,
  nativeId: string,
  projectRoot?: string | null,
  sourceOverride?: string | null
): Promise<ExportPlan> {
  return invoke<ExportPlan>("agent_assets_plan_export", {
    tool,
    kind,
    scope,
    nativeId,
    projectRoot: projectRoot ?? null,
    sourceOverride: sourceOverride ?? null,
  });
}

/**
 * 打包：plan_export → 磁盘收集 → 路径检查 → SHA-256（契约 §3）。
 * sourceOverride 语义同 planAgentAssetExport（手选导入必须传）。
 */
export async function packAgentAsset(
  tool: string,
  kind: AssetKind,
  scope: AssetScope,
  nativeId: string,
  projectRoot?: string | null,
  sourceOverride?: string | null
): Promise<AssetBundle> {
  return invoke<AssetBundle>("agent_assets_pack", {
    tool,
    kind,
    scope,
    nativeId,
    projectRoot: projectRoot ?? null,
    sourceOverride: sourceOverride ?? null,
  });
}

/**
 * 手选原生文件/目录导入（契约 §7 / §7.3）：逐项解析，单项失败不影响整批。
 * 命令返回裸数组（整批失败只可能是宿主/命令异常）；成功项字段与 inspect 同构，
 * 手选导入的 asset.scope 固定为 user；后续 plan/pack 必须传 sourceOverride。
 */
export async function importAgentAssetFiles(
  tool: string,
  kind: AssetKind,
  paths: string[]
): Promise<ImportCandidate[]> {
  return invoke<ImportCandidate[]>("agent_assets_import_files", {
    tool,
    kind,
    paths,
  });
}

/** 远端资源列表（仅元数据，支持 tool/kind/scope/q 筛选与分页）。 */
export async function listRemoteAgentAssets(
  query: RemoteAssetQuery = {}
): Promise<RemoteAssetPage> {
  return invoke<RemoteAssetPage>("agent_assets_list_remote", {
    query: {
      tool: query.tool ?? null,
      kind: query.kind ?? null,
      scope: query.scope ?? null,
      q: query.q ?? null,
      page: query.page ?? null,
      page_size: query.pageSize ?? null,
    },
  });
}

/**
 * 创建远端资源（POST /agent-assets）。
 * clientRequestId 为幂等键：断网重试必须复用同一个 UUID，且重试内容保持不变；
 * 需要拿到最新内容重新打包时应改用新请求 ID 或先走预览。
 */
export async function uploadAgentAsset(
  bundle: AssetBundle,
  clientRequestId: string
): Promise<RemoteAssetResult> {
  return invoke<RemoteAssetResult>("agent_assets_upload", {
    bundle,
    clientRequestId,
  });
}

/**
 * 更新已有资源产生新版本（PUT /agent-assets/<id>）。
 * expectedVersion 与各自服务端当前版本不一致时返回 VERSION_CONFLICT（409，
 * details.current_version），调用方应重新 preview/pack 后再试或改为另存新资源。
 */
export async function updateRemoteAgentAsset(
  assetId: string,
  expectedVersion: number,
  bundle: AssetBundle
): Promise<RemoteAssetResult> {
  return invoke<RemoteAssetResult>("agent_assets_update_remote", {
    assetId,
    expectedVersion,
    bundle,
  });
}

/** 删除远端资源及其版本，版本不一致时返回 VERSION_CONFLICT。 */
export async function deleteRemoteAgentAsset(
  assetId: string,
  expectedVersion: number
): Promise<void> {
  return invoke<void>("agent_assets_delete_remote", { assetId, expectedVersion });
}

/** 某资源的版本列表（按版本降序）。 */
export async function listAgentAssetRevisions(
  assetId: string
): Promise<RemoteRevision[]> {
  return invoke<RemoteRevision[]>("agent_assets_list_revisions", { assetId });
}

/** 下载某版本的资源包信封（下载本身不复验，调用方在预览/安装前复验）。 */
export async function fetchAgentAssetBundle(
  assetId: string,
  version: number
): Promise<AssetBundle> {
  return invoke<AssetBundle>("agent_assets_fetch_bundle", { assetId, version });
}

/**
 * 把资源包原样导出到本机目录（契约 §7.2）。
 * 返回写入/跳过清单与备份目录，warnings 为逐条人读提示。
 * wire 字段为 snake_case（backup_dir）；这里保留对旧 camelCase 实现的兼容，
 * 避免联调期因 serde 命名差异导致 UI 显示 undefined（不影响调用参数）。
 */
export async function exportAgentAssetBundleToDisk(
  bundle: AssetBundle,
  destDir: string,
  overwrite: boolean
): Promise<DiskExportResult> {
  const raw = await invoke<{
    written?: string[];
    skipped?: AssetSkippedPath[];
    backupDir?: string | null;
    backup_dir?: string | null;
    warnings?: string[];
  }>("agent_assets_export_to_disk", {
    bundle,
    destDir,
    overwrite,
  });
  return {
    written: raw.written ?? [],
    skipped: raw.skipped ?? [],
    backup_dir: raw.backup_dir ?? raw.backupDir ?? null,
    warnings: raw.warnings ?? [],
  };
}

/**
 * 安装资源包到本机指定作用域（契约 §7.2）。
 * project 作用域必须传 projectRoot；tool_instructions 为目标工具的手动注册步骤。
 * 返回字段同样兼容 camelCase / snake_case 两种 serde 命名（同 export 命令）。
 */
export async function installAgentAssetBundle(
  bundle: AssetBundle,
  targetScope: AssetScope,
  projectRoot: string | null,
  overwrite: boolean
): Promise<InstallResult> {
  const raw = await invoke<{
    installedPaths?: string[];
    installed_paths?: string[];
    skipped?: AssetSkippedPath[];
    backupDir?: string | null;
    backup_dir?: string | null;
    toolInstructions?: string | null;
    tool_instructions?: string | null;
    warnings?: string[];
  }>("agent_assets_install", {
    bundle,
    targetScope,
    projectRoot: projectRoot ?? null,
    overwrite,
  });
  return {
    installed_paths: raw.installed_paths ?? raw.installedPaths ?? [],
    skipped: raw.skipped ?? [],
    backup_dir: raw.backup_dir ?? raw.backupDir ?? null,
    tool_instructions:
      raw.tool_instructions ?? raw.toolInstructions ?? null,
    warnings: raw.warnings ?? [],
  };
}
