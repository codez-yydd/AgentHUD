// 与 Rust 后端 serde 结构一一对应

/** 速度口径质量标记（与 Rust token_speed::SpeedQuality 契约一致）：
 *  - generation：客户端首个有效输出 → 完成事件的流式观测速度，非服务端解码；
 *  - request_average：仅有请求总耗时的近似值（claude/kimi），界面带 ≈。 */
export type SpeedQuality = "generation" | "request_average";

/** 速度口径的可加总字段（Rust SpeedMetrics flatten 进 ModelStat/OverallStat，
 *  camelCase、缺省省略；同步链路旧数据无这些字段，按缺省处理）。 */
export interface SpeedContractFields {
  /** 速度合格样本的输出 token 合计（可加总分子；无合格样本省略） */
  speedOutputTokens?: number | null;
  /** 速度合格样本的生成毫秒合计（可加总分母；为 0/缺失时不显示速度） */
  speedGenerationMs?: number | null;
  /** 速度合格样本数（独立于请求数的计数） */
  speedSampleCount?: number | null;
  /** TTFT 有效样本数（avg_ttft_ms 自己的样本集合，与速度样本独立） */
  ttftSampleCount?: number | null;
  /** 速度口径质量标记（无速度省略） */
  speedQuality?: SpeedQuality | null;
  /**
   * 本机输出 Token 快照（mergeStats 冻结，request_average 折叠权重专用）：
   * mergeStats 叠加远端 Token 之前，把本机行当时的 output_tokens 冻结在此。
   * 合并后的 output_tokens 已含远端 Token，不能充当仅反映本机样本的
   * avg_tps 的加权权重（否则远端设备用量会改变本机显示速度）。纯前端
   * 内部字段——Rust 契约与远端同步协议均不产生/不消费；foldModelStatRows
   * 折叠时缺失回退 output_tokens（纯本机数据二者相等，行为不变）。
   * 仅 request_average 口径使用：generation 折叠的权重是
   * speedOutputTokens/speedGenerationMs 分子分母，与本字段无关。
   */
  localSpeedWeightTokens?: number | null;
}

export interface ModelStat extends SpeedContractFields {
  model_id: string;
  provider_id: string;
  requests: number;
  input_tokens: number;
  output_tokens: number;
  cache_read_tokens: number;
  cache_write_tokens: number;
  reasoning_tokens: number;
  total_tokens: number;
  /** 平均输出速度 tok/s：zcode = speedOutputTokens×1000/speedGenerationMs
   *  （生成口径）；claude/kimi = 逐行请求平均的聚合（request_average，带 ≈） */
  avg_tps?: number | null;
  max_tps?: number | null;
  /** 平均首字延迟 ms（仅 ZCode 库有 TTFT 数据） */
  avg_ttft_ms?: number | null;
}

export interface OverallStat extends SpeedContractFields {
  requests: number;
  input_tokens: number;
  output_tokens: number;
  cache_read_tokens: number;
  cache_write_tokens: number;
  reasoning_tokens: number;
  total_tokens: number;
  avg_tps?: number | null;
  max_tps?: number | null;
  avg_ttft_ms?: number | null;
}

/** 最近使用的模型（口径：最新一条用量记录，非配置态的"当前选中"） */
export interface CurrentModel {
  model_id: string;
  provider_id: string;
  last_used_ms: number;
}

export interface Stats {
  from_ms: number;
  to_ms: number;
  overall: OverallStat;
  by_model: ModelStat[];
  earliest_ms: number | null;
  latest_ms: number | null;
  current_model?: CurrentModel | null;
}

export interface ModelInfo {
  provider_id: string;
  model_id: string;
}

export interface ModelPrice {
  input: number;
  output: number;
  cache_read: number;
  cache_write?: number;
}

export interface PricingConfig {
  usd: Record<string, ModelPrice>;
  /** 隐藏名单：已从列表删除的模型 id（阻止其因数据库出现过再次出现在列表与差异提醒中） */
  hidden?: string[];
}

export interface CostResult {
  total_cny: number;
  total_usd: number;
  per_model_cny: { model_id: string; cost: number }[];
  per_model_usd: { model_id: string; cost: number }[];
}

export type Currency = "cny" | "usd";

/** 币种来源（主窗口设置页）：follow = 跟随语言（默认，行为与升级前一致）；
 *  cny / usd = 用户手动指定（全部页面 + 菜单栏标题的折算币种跟随） */
export type CurrencyMode = "follow" | "cny" | "usd";

/** 币种设置（get_currency_setting / set_currency_mode 回执）：
 *  mode 三态 + 解析后的生效币种（follow 时 = 语言推导值） */
export interface CurrencySetting {
  mode: CurrencyMode;
  currency: Currency;
}

/** 应用级设置（~/.agenthud/app-settings.json）：主窗口设置页读写。
 *  auto_capture = ZCode 换账号自动捕获开关（默认开；文件缺失/损坏回退开） */
export interface AppSettings {
  autoCapture: boolean;
}

export type RangePreset = "today" | "1d" | "7d" | "30d" | "custom";

// ===== 趋势图：时间序列分桶（与 Rust lib.rs TrendBucket 结构一一对应） =====

/** 趋势图分桶粒度 */
export type TrendBucket = "hour" | "day";

/** 趋势桶内单模型的 token 聚合（报告页「用量趋势」按模型分柱用；
 *  input/output/cache_read 供前端在报告范围内切片后重算模型花费
 *  （导出 Markdown / 分享卡模型 TOP5）；旧数据与远端旧服务可能缺省，
 *  消费方按 0 处理） */
export interface TrendPointModel {
  /** Per-model list cost supplied by Cursor events, when available. */
  cost_usd?: number;
  model_id: string;
  provider_id: string;
  requests: number;
  input_tokens?: number;
  output_tokens?: number;
  cache_read_tokens?: number;
  total_tokens: number;
}

/** 单个桶的汇总（含两种货币花费，前端无需再算） */
export interface TrendPoint {
  /** 桶标签："14:00"（小时）或 "08-04"（日） */
  label: string;
  /** 桶内总 token */
  total_tokens: number;
  /** 桶内总请求数 */
  requests: number;
  /** 桶内人民币花费 */
  cost_cny: number;
  /** 桶内美元花费 */
  cost_usd: number;
  /** 桶内按模型聚合（get_trend / 各 Agent usage 命令与远端桶透传；
   *  旧数据 / 远端旧服务可能缺省，仅报告页模型维度日柱状图消费） */
  by_model?: TrendPointModel[];
}

// ===== 用量报告：缓存命中率两期对比（仅本机本地来源；见 request_logs.rs） =====

export type CacheHitPeriodStatus =
  | "ok"
  | "zero_denominator"
  | "missing_fields"
  | "invalid_tokens"
  | "no_data"
  | "insufficient_history"
  | "error";

export type CacheHitComparisonStatus =
  | "comparable"
  | "no_current"
  | "no_previous"
  | "no_data"
  | "insufficient_history"
  | "missing_fields"
  | "invalid_tokens"
  | "zero_denominator"
  | "error";

export interface CacheHitPeriod {
  requests: number;
  known_samples: number;
  cache_read_tokens: number | null;
  denominator_tokens: number | null;
  cache_hit_rate: number | null;
  status: CacheHitPeriodStatus;
  missing_fields: string[];
  invalid_rows: number;
}

export interface CacheHitSourceComparison {
  source: string;
  basis: "included_input" | "separate_input_cache_read_cache_write";
  current: CacheHitPeriod;
  previous: CacheHitPeriod;
  delta_percentage_points: number | null;
  status: CacheHitComparisonStatus;
  earliest_ms: number | null;
  history_insufficient: boolean;
  /** Present for the current-period failure/retry card (same report IPC). */
  request_outcomes?: RequestOutcomeSummary | null;
}

export type RequestOutcomeStatus =
  | "ok"
  | "partial"
  | "missing_fields"
  | "no_data"
  | "error";

/** Aggregate-only failure/retry evidence for one local source in the current range. */
export interface RequestOutcomeSummary {
  status: RequestOutcomeStatus;
  requests: number;
  failed_requests: number | null;
  cancelled_requests: number | null;
  retry_requests: number | null;
  retry_attempts: number | null;
  related_requests: number | null;
  related_cost_usd: number | null;
  related_cost_cny: number | null;
  related_priced_requests: number;
  related_unpriced_requests: number;
  related_invalid_token_rows: number;
  cost_error: boolean;
  related_partial: boolean;
  status_missing: boolean;
  retry_missing: boolean;
  status_unknown_rows: number;
  retry_unknown_rows: number;
}

export interface CacheHitComparison {
  from_ms: number;
  to_ms: number;
  prev_from_ms: number;
  prev_to_ms: number;
  sources: CacheHitSourceComparison[];
  failed_sources: string[];
}

export interface ReportCacheComparisonRequest {
  from_ms: number;
  to_ms: number;
  prev_from_ms: number;
  prev_to_ms: number;
  sources: string[];
}

// ===== Coding Plan 额度查询（与 Rust quota.rs 结构一一对应） =====

/** MCP 工具用量明细（仅 MCP 月度额度会出现） */
export interface McpUsageDetail {
  /** 工具代号：search-prime / web-reader / zread ... */
  modelCode: string;
  /** 该工具已用次数 */
  usage: number;
}

/** 单条用量限制 */
export interface QuotaLimit {
  /** "TOKENS_LIMIT" | "TIME_LIMIT"（TIME_LIMIT 即 MCP 月度额度） */
  type: string;
  /** 接口窗口单位：3 = 小时，6 = 周（仅 token 额度有） */
  unit?: number;
  /** 窗口数量：5 小时窗口为 5，周窗口为 1（仅 token 额度有） */
  number?: number;
  /** 已用百分比 0-100 */
  percentage: number;
  /** 下次重置时间（毫秒时间戳，可能为 null；MCP 月度额度通常无此字段）
   *  注：后端 serde 用 rename 对齐 API 的驼峰字段，输出给前端也是 nextResetTime */
  nextResetTime: number | null;
  /** MCP 已用次数（仅 MCP 月度额度有） */
  currentValue?: number;
  /** MCP 总额度次数（仅 MCP 月度额度有；注意后端字段名是 usage，不是 total） */
  usage?: number;
  /** MCP 按工具拆分明细（仅 MCP 月度额度有） */
  usageDetails?: McpUsageDetail[];
}

/** 额度查询结果：套餐等级 + 5小时/每周/MCP 用量 */
export interface QuotaResult {
  /** 套餐等级："pro" / "max" ... */
  level: string;
  hour5: QuotaLimit | null;
  weekly: QuotaLimit | null;
  /** MCP 月度用量（已用次数 + 总量 + 百分比） */
  mcp: QuotaLimit | null;
}

// ===== 多设备同步（与 Rust sync.rs 结构一一对应） =====

export type SyncMode = "manual" | "auto";

/** 同步配置（~/.agenthud/sync.json） */
export interface SyncConfig {
  speed_evidence_version?: number;
  /** proto 10 计时/状态字段一次性重传标记：0 未触发，1 已触发（Claude 修订游标已清零、Codex 定向重传待做），2 Codex 定向通道已传完（Claude 的重扫进度由其修订游标独立决定，与本标记无关）；断开连接归 0 */
  timing_fields_version?: number;
  enabled: boolean;
  mode: SyncMode;
  interval_seconds: number;
  server_url: string;
  device_id: string;
  device_name: string;
  device_token: string;
  last_uploaded_rowid: number;
  /** Codex 会话已上传到的 rowid（与 last_uploaded_rowid 同款水位线机制） */
  last_uploaded_codex_rowid: number;
  /** Claude 会话已上传到的 rowid（与上面两个游标相互独立） */
  last_uploaded_claude_rowid: number;
  /** Claude 修订行已补传到的 updated_at 毫秒时间戳（流式终值修正） */
  last_uploaded_claude_rev_ts: number;
  last_uploaded_snapshot_ts: number;
  /** Agent 额度快照已上传到的时间戳游标 */
  last_uploaded_agent_quota_snapshot_ts: number;
  last_uploaded_extended_quota_ts?: number;
  last_uploaded_provider_quota_ts?: number;
  last_uploaded_grok_quota_ts?: number;
  last_uploaded_bailian_quota_ts?: number;
  last_uploaded_stepfun_quota_ts?: number;
  last_sync_at: number;
}

/** 注册请求（UI 填写 server_url + master_token + name） */
export interface RegisterRequest {
  server_url: string;
  master_token: string;
  device_name: string;
}

/** 手动同步结果 */
export interface SyncOutcome {
  uploaded: number;
  new_max_rowid: number;
  last_sync_at: number;
}

/** 设备信息 */
export interface DeviceInfo {
  device_id: string;
  device_name: string;
  created_at: number;
  record_count?: number;
  /** 最后活跃时刻（最后一条明细的 started_at 毫秒）：新版服务端返回；
   *  旧服务端不返回、只传过快照的设备为 null——两态均显示 — */
  last_seen_at?: number | null;
}

/** 同步服务端连通性探测结果（ping_sync_server 命令）：
 *  disabled=未注册（无 device_token）；ok=/health 可达；
 *  unreachable=网络层失败（detail 带原因）；error=本地配置读取失败 */
export interface SyncPingResult {
  status: "disabled" | "ok" | "unreachable" | "error";
  detail?: string;
}

/** 远端整体汇总（与本地 OverallStat 字段一致） */
export interface RemoteOverall {
  requests: number;
  input_tokens: number;
  output_tokens: number;
  cache_read_tokens: number;
  cache_write_tokens: number;
  reasoning_tokens: number;
  total_tokens: number;
  /** Rust 反序列化发现 total_tokens 或 requests 缺失时下发；
   *  完整响应省略该字段。前端据此回退旧趋势切片。 */
  incomplete?: boolean;
}

/** 远端模型分组（与本地 ModelStat 字段一致） */
export interface RemoteModelStat {
  model_id: string;
  provider_id: string;
  /** 数据来源："zcode" | "codex" | "claude" | "kimi" | "cursor" | "dsh"
   *  | "opencode" | "minimaxcode"（旧数据无此字段时后端默认 "zcode"） */
  source: string;
  requests: number;
  input_tokens: number;
  output_tokens: number;
  cache_read_tokens: number;
  cache_write_tokens: number;
  reasoning_tokens: number;
  total_tokens: number;
}

/** 远端趋势桶内模型 */
export interface RemoteTrendBucketModel {
  source?: string;
  cache_write_tokens?: number;
  model_id: string;
  provider_id: string;
  requests: number;
  input_tokens: number;
  output_tokens: number;
  cache_read_tokens: number;
  total_tokens: number;
}

/** 远端趋势桶（服务端按 UTC 分桶，label 为 ISO 字符串） */
export interface RemoteTrendBucket {
  label: string;
  by_model: RemoteTrendBucketModel[];
  total_tokens: number;
  requests: number;
  codex_modes?: CodexUsageByMode;
}

/** /usage 返回的远端聚合 */
export interface RemoteUsage {
  from_ms: number;
  to_ms: number;
  overall: RemoteOverall;
  by_model: RemoteModelStat[];
  trend: RemoteTrendBucket[];
  /** 旧同步服务不返回此字段。空对象表示支持模式同步，当前范围没有证据。 */
  codex_modes?: CodexUsageByMode;
}

/** 清理状态 */
export interface AutoCleanupConfig {
  auto_enabled: boolean;
  auto_days: number;
}

export interface CleanupStatus {
  total_records: number;
  devices: DeviceInfo[];
  auto_config: AutoCleanupConfig;
}

/** 清理执行结果 */
export interface CleanupResult {
  action: string;
  records_deleted: number;
  devices_deleted?: number;
}

/** 设备合并结果 */
export interface MergeResult {
  records_moved: number;
  snapshots_moved: number;
}

/** 设备改名结果 */
export interface RenameResult {
  updated: number;
}

/** 设备筛选选项 */
export type DeviceFilter = "all" | "local" | string; // string 为具体 device_id

// ===== 周额度追踪 / 对比页（与 Rust quota_history.rs 一一对应）=====

/** 单条额度快照（jsonl 一行） */
export interface QuotaSnapshot {
  /** 采样毫秒时间戳 */
  ts: number;
  /** 归属账号指纹（Rust 侧 None 时省略该字段） */
  account?: string | null;
  /** 套餐等级："pro" / "max" ... */
  level: string;
  /** weekly 已用百分比 0-100 */
  weekly_pct: number;
  /** weekly 下次重置时间（毫秒） */
  weekly_reset: number | null;
  /** 5 小时窗口已用百分比 */
  hour5_pct: number;
  /** MCP 月度已用百分比 */
  mcp_pct: number;
  /** MCP 已用次数 */
  mcp_used: number | null;
  /** MCP 总额度次数 */
  mcp_total: number | null;
}

// ===== Agent 额度快照（Codex / Claude / Cursor） =====

export type AgentQuotaSource = "codex" | "claude" | "cursor" | "kimi" | "gemini";

/** Agent 额度窗口键。hour5/weekly 用于 Codex / Claude，cursor_* 用于 Cursor。 */
export type AgentQuotaWindowKey =
  | "pro"
  | "flash"
  | "flash_lite"
  | "hour5"
  | "weekly"
  | "cursor_auto"
  | "cursor_api"
  | "cursor_total"
  | "codex_30d"
  | "opus_weekly"
  | "sonnet_weekly"
  | "claude_budget"
  | "monthly";

export interface AgentQuotaWindow {
  key: AgentQuotaWindowKey;
  used_pct: number;
  reset_at: number | null;
}

/** Grok 旧月账单的已用美元金额；独立于百分比窗口，仅本机历史携带。 */
export interface GrokMonthlyUsage {
  used_usd: number;
  /** 缺少重置时间时后端省略该字段。 */
  reset_at?: number | null;
}

/** Agent 实时额度采样（本地 JSONL 与同步协议共用）。 */
export interface AgentQuotaSnapshot {
  /** Local login period, independent of the account and credential. */
  login_period?: string;
  source: AgentQuotaSource;
  ts: number;
  plan_type: string | null;
  windows: AgentQuotaWindow[];
}

/** 带来源设备的远端 Agent 额度采样。 */
export interface RemoteAgentQuotaSnapshot extends AgentQuotaSnapshot {
  device_id: string;
}

// ===== provider 通道额度快照历史（额度驾驶舱页读取用）=====

/** 通道无关的额度窗口采样（key 为各 provider 归一后的稳定键：
 *  hour5 / weekly / monthly / credits 等，比 CLI 通道的窗口键联合更宽） */
export interface QuotaHistoryWindow {
  key: string;
  /** 已用百分比 0-100 */
  used_pct: number;
  /** 窗口下次重置时间（毫秒；缺省为 null） */
  reset_at: number | null;
}

/** provider 通道额度快照（provider_quota_history 一行）：结构与 Rust 侧
 *  AgentQuotaSnapshot 一致，source 为 provider 名（凭证型来源），
 *  label 仅用于展示。used_pct 均为已用
 *  口径，剩余 = 100 − 已用。 */
export interface ProviderQuotaHistorySnapshot {
  /** 本机确认的凭证周期，未确认的旧记录不能用于当前额度。 */
  login_period?: string;
  source: string;
  ts: number;
  plan_type?: string | null;
  windows: QuotaHistoryWindow[];
  /** 凭证备注名（账号维度） */
  label?: string | null;
  /** 套餐展示名 */
  plan_name?: string | null;
  /** 按量计费余额（余额型 provider） */
  balance?: ProviderQuotaBalance | null;
  /** 查询失败原因（错误态快照） */
  message?: string | null;
  /** Grok 本月已用金额（无百分比、无总量时存在）。 */
  grok_monthly?: GrokMonthlyUsage | null;
  /** OpenCode Go 来源（仅额度驾驶舱 IPC 附带；不落盘、不同步）。 */
  opencode_origin?: "local" | "official";
}

/** 某个来源/窗口的今日增量。 */
export interface AgentQuotaDelta {
  /** Local login period, independent of the account and credential. */
  login_period?: string;
  pct: number;
  samples: number;
}

export type AgentQuotaDeltaMap = Partial<
  Record<AgentQuotaSource, Partial<Record<AgentQuotaWindowKey, AgentQuotaDelta>>>
>;

// ===== 远端额度快照（多设备跨设备支持）=====

/** 远端额度快照（带 device_id，字段与 QuotaSnapshot 对齐 + device_id） */
export interface RemoteSnapshot extends QuotaSnapshot {
  /** 来源设备 id */
  device_id: string;
}

/** 对比页：单个周期的 token 聚合结果 */
export interface WeeklyTokenBucket {
  reset_at: number;
  end_at: number;
  total_tokens: number;
  requests: number;
}

// ===== 价格同步（内置参考表 diff 提示，不自动覆盖）=====

/** 单条价格差异（模型级：以 USD 参考原始价为判定基准） */
export interface PriceDiffItem {
  /** 模型 id */
  model_id: string;
  /** 用户当前 USD 价格（新增模型时为 null） */
  user: ModelPrice | null;
  /** 参考 USD 价格（每百万 token） */
  default: ModelPrice;
  /** 变体名回退匹配时实际命中的参考表模型 id（如 "gpt-5.6-sol" 命中 "gpt-5"），
   *  精确/点号归一命中时为 null */
  reference_id: string | null;
}

/** 完整差异结果 */
export interface PricingDiff {
  /** 内置参考表版本号 */
  version: string;
  /** 新增模型（参考有、用户未配置，应用时写入 USD） */
  new_models: PriceDiffItem[];
  /** USD 价格变动（用户已配但与参考不同） */
  changed: PriceDiffItem[];
  /** 实际在用但无任何价格的模型（花费按 0 计，需手动补价） */
  missing: string[];
}

/** 应用价格更新的单条请求 */
export interface ApplyPriceItem {
  model_id: string;
  currency: Currency;
  price: ModelPrice;
}

// ===== 网络代理（~/.agenthud/proxy.json，models.dev 同步与汇率更新共用）=====

/** 网络代理配置 */
export interface ProxyConfig {
  /** 代理地址，如 http://127.0.0.1:7890 或 socks5://127.0.0.1:7890；空串 = 直连 */
  proxy: string;
}

// ===== models.dev 官方价格在线同步 =====

/** models.dev 在线同步结果 */
export interface ModelsdevSyncResult {
  /** 与内置检查同构的价格差异（version 固定为 "models.dev"） */
  diff: PricingDiff;
  /** 数据抓取时间（ms 时间戳，前端格式化为"数据时间"） */
  fetched_at: number;
  /** 是否来自本地缓存（网络失败降级，前端标注"缓存（离线）"） */
  from_cache: boolean;
}

// ===== 全局快捷键（~/.agenthud/shortcut.json）=====

/** 全局快捷键配置 */
export interface ShortcutConfig {
  enabled: boolean;
  /** Tauri accelerator 格式，如 "alt+shift+z" */
  accelerator: string;
}

// ===== Cursor 用量统计（与 Rust cursor.rs 结构一一对应）=====

/** Cursor 配置（~/.agenthud/cursor.json） */
export interface CursorConfig {
  /** cookie 来源："auto"（读 Cursor 应用本地 DB）| "manual"（手动粘贴） */
  cookie_source: "auto" | "manual";
  /** 手动 cookie 头 */
  cookie_header: string;
  /** USD→CNY 汇率（汇总页合并花费用） */
  usd_cny_rate: number;
  /** 是否每日自动联网更新汇率 */
  fx_rate_auto: boolean;
  /** 汇率最近一次联网获取的时间（ms 时间戳，null=从未获取过） */
  fx_rate_fetched_at: number | null;
  /** 汇率最近一次获取成功的来源名（如 "er-api"） */
  fx_rate_source: string | null;
}

/** Cursor 套餐额度信息（金额单位为美分） */
export interface CursorPlanInfo {
  enabled: boolean | null;
  used_cents: number | null;
  limit_cents: number | null;
  remaining_cents: number | null;
  total_pct: number | null;
  auto_pct: number | null;
  api_pct: number | null;
  /** Active unified weekly pool shared with Grok (local only). */
  weekly?: {
    used_pct: number;
    reset_at: number;
  } | null;
}

/** Cursor 按需用量（金额单位为美分） */
export interface CursorOnDemandInfo {
  enabled: boolean | null;
  used_cents: number | null;
  limit_cents: number | null;
  remaining_cents: number | null;
  /** Validated monthly on-demand period bounds (ms); absent for legacy values. */
  period_start?: number | null;
  /** Monthly on-demand reset time (ms), separate from weekly and billing resets. */
  resets_at?: number | null;
}

/** Cursor 独立预算金额（美分；缺失/null 表示未知） */
export interface CursorBudgetInfo {
  used_cents?: number | null;
  limit_cents?: number | null;
  remaining_cents?: number | null;
}

/** Cursor events 聚合汇总 */
export interface CursorEventsSummary {
  /** API 标价总花费（美元） */
  total_cost_usd: number;
  /** 套餐实际扣费（美元），null 表示部分事件缺失 */
  metered_cost_usd: number | null;
  total_tokens: number;
  input_tokens: number;
  output_tokens: number;
  cache_read_tokens: number;
  requests: number;
}

/** Cursor 根据今天 events 扣费换算出的额度增量（百分比）。 */
export interface CursorTodayQuota {
  auto_pct: number | null;
  api_pct: number | null;
}

/** Cursor 每日明细（趋势图用） */
export interface CursorDailyEntry {
  /** 日期标签 "08-13"（MM-DD） */
  date: string;
  cost_usd: number;
  total_tokens: number;
  requests: number;
}

/** Cursor 按模型聚合 */
export interface CursorModelStat {
  model: string;
  cost_usd: number;
  total_tokens: number;
  input_tokens: number;
  output_tokens: number;
  cache_read_tokens: number;
  requests: number;
}

/** Cursor 按「日 + 模型」聚合（events 后端按日拆分，供任意范围切片） */
export interface CursorModelDailyEntry extends CursorModelStat {
  /** 完整日期 "2026-08-13"（本地时区） */
  date: string;
}

/** Usage-only Cursor views do not receive account details or plan information. */
export interface CursorEventUsage {
  events_incomplete: boolean;
  events: CursorEventsSummary;
  daily: CursorDailyEntry[];
  by_model: CursorModelStat[];
  by_model_daily: CursorModelDailyEntry[];
}

/** Cursor 完整快照（get_cursor_usage 返回） */
export interface CursorSnapshot {
  login_period: string;
  /** 是否成功登录并获取到数据 */
  logged_in: boolean;
  error: string | null;
  /** events 拉取失败时的错误信息（套餐数据可能仍可用） */
  events_error: string | null;
  events_incomplete: boolean;
  account_email: string | null;
  account_name: string | null;
  membership_type: string | null;
  billing_cycle_start: string | null;
  billing_cycle_end: string | null;
  plan: CursorPlanInfo | null;
  on_demand: CursorOnDemandInfo | null;
  /** individualUsage.overall：个人消费限额 */
  personal_budget?: CursorBudgetInfo | null;
  /** teamUsage.pooled：团队共享额度 */
  team_pool?: CursorBudgetInfo | null;
  events: CursorEventsSummary | null;
  today_quota?: CursorTodayQuota | null;
  daily: CursorDailyEntry[];
  by_model: CursorModelStat[];
  /** 按「日 + 模型」聚合：今日/近 7 天等范围切片用；旧后端可能缺省 */
  by_model_daily?: CursorModelDailyEntry[];
  /** 最近使用的模型（范围内最新一条带模型名的用量事件） */
  current_model?: CurrentModel | null;
}

/** 主面板标签 */
export type StatsTab =
  | "summary"
  | "projects"
  | "speed"
  | "zai"
  | "codex"
  | "claude"
  | "cursor"
  | "kimi"
  // 本地采集型（读取本地会话数据，无凭证可录、无订阅额度窗口）
  | "copilot"
  | "dsh"
  // 凭证驱动的新 provider（通用额度面板，数据接入逐步上线）
  | "gemini"
  | "grok"
  | "qoder"
  | "opencodego"
  | "minimax"
  | "moonshot"
  | "deepseek"
  | "longcat"
  | "kilo"
  | "synthetic"
  | "mimo"
  | "alibaba"
  | "alibabatoken"
  | "stepfun"
  | "doubao";

// ===== 模型速度统计（model_speed.rs get_model_speed 契约）=====

/** 速度口径（后端 token_speed::SpeedQuality 契约）：generation = 精确生成
 *  窗口（zcode 事件时刻）；request_average = 请求平均近似（导入库 / 远端
 *  行按总耗时折算、含首字延迟，界面加 ≈ 前缀） */
export type ModelSpeedQuality = "generation" | "request_average";

/** 速度页数据口径："local" = 仅本机；"all" = 全部设备（并入同步服务端上
 *  其他设备的明细，远端行只进近似口径样本池） */
export type ModelSpeedScope = "local" | "all";

/** 自定义查询区间（半开 [fromMs, toMs)，含上界 started_at < toMs；from
 *  与 to 同时下发时后端忽略 days 走区间模式，to 可在过去——历史区间固定
 *  不按此刻推算） */
export interface ModelSpeedWindow {
  fromMs: number;
  toMs: number;
}

/** 单组模型速度统计（近段窗口聚合；分组键 = source + provider + modelId，
 *  同名模型跨来源 / 跨渠道不合并；速度 = output ÷ 窗口毫秒口径，
 *  null = 对应统计无可信样本/老库降级） */
export interface ModelSpeedStat {
  modelId: string;
  /** 来源名（后端来源："zcode"|"codex"|"claude"|"kimi"|"dsh"|"opencode"|
   *  "minimaxcode"|"copilot"|"gemini"；分组键之一） */
  source: string;
  provider: string;
  requests: number;
  /** 本机行数（纯本机计数；全部设备口径下 requests 含远端行——成功率
   *  聚合的权重口径，本机模式下两者相等） */
  localRequests: number;
  /** 速度合格样本数（通过行级判定的请求数；与 requests 总数口径不同，
   *  无可信样本为 null） */
  speedSampleCount: number | null;
  /** 组级速度口径（null = 该组无速度样本，如 codex 无耗时列） */
  speedQuality: ModelSpeedQuality | null;
  /** 成功率（completed 行占比，0–1；status 列缺失的老库为 null） */
  successRate: number | null;
  avgTps: number | null;
  p10Tps: number | null;
  p50Tps: number | null;
  p90Tps: number | null;
  ttftMinMs: number | null;
  ttftAvgMs: number | null;
  ttftP90Ms: number | null;
  durAvgMs: number | null;
  durP90Ms: number | null;
  /** 输入 token 均值（input_tokens 原值，含缓存读） */
  inAvg: number;
  inMax: number;
  /** 窗口内累计输入 token（含缓存读；大窗速度页展示总量、均值进 title） */
  inTotal: number;
  outAvg: number;
  outMax: number;
  /** 窗口内累计输出 token */
  outTotal: number;
}

/** get_model_speed 的返回：统计分组 + 远端拉取是否失败（scope="all" 时
 *  同步未启用 / 未注册设备 / 网络失败 / 旧服务端等为 true，本机数据照常；
 *  本机模式恒 false） */
export interface ModelSpeedResponse {
  stats: ModelSpeedStat[];
  remoteFailed: boolean;
}

// ===== 通用凭证体系（与 Rust provider_credentials 模块结构一一对应）=====

/** 凭证类型：API Key / Cookie / 长效 Token（按各 provider 的认证方式选择） */
export type CredentialKind = "apiKey" | "cookie" | "token";

/** 最近一次校验结果（provider 额度查询完成后由后端回写） */
export interface ProviderCredentialCheck {
  status: "ok" | "error";
  /** 校验时刻（ms 时间戳） */
  at: number;
  /** 失败原因（不含 secret；成功为 null） */
  message: string | null;
}

/** 凭证元数据（list_provider_credentials 返回；只有掩码，永远拿不到明文） */
export interface ProviderCredentialMeta {
  id: string;
  label: string;
  kind: CredentialKind;
  /** 掩码展示（前 6 后 4；短串只露首尾 2 位） */
  maskedSecret: string;
  /** "cn" | "global" | null（部分 provider 区分国内/国际站） */
  region: string | null;
  createdAt: number;
  updatedAt: number;
  lastCheck: ProviderCredentialCheck | null;
}

// ===== 通用额度面板展示模型 =====
// 纯展示契约：后续各 provider 接入时把其额度接口响应映射为本结构，
// GenericQuotaPanel 不感知具体 provider 的接口差异。

/** 单个用量窗口（如 5 小时窗 / 周窗 / 月窗） */
export interface ProviderQuotaWindow {
  /** 窗口标识（provider 内部去重用，如 "hour5" / "weekly"） */
  key: string;
  /** 展示标题（已本地化的短语，如 "5h" / "本周"） */
  title: string;
  /** 已用百分比 0-100（缺省时只展示 used/total） */
  usedPercent?: number;
  /** 已用量（配窗口 unit 展示） */
  used?: number;
  /** 总量 */
  total?: number;
  /** 数量单位（"次" / "token" 等，已本地化） */
  unit?: string;
  /** 下次重置时间（ms 时间戳） */
  resetsAt?: number;
}

/** 按量计费余额（DeepSeek / 通义 Token 等充值型 provider） */
export interface ProviderQuotaBalance {
  /** 当前余额 */
  amount: number;
  /** 币种符号或代码（"$" / "¥" / "CNY"） */
  currency: string;
  /** 累计赠送（有值时与 toppedUp 拆分展示） */
  granted?: number;
  /** 累计充值 */
  toppedUp?: number;
  /** 累计消费（DSH 本地登录通路有值） */
  totalCost?: number;
  /** 服务端明确余额暂不可用；仅本机展示，旧历史缺省为 false */
  apiUnavailable?: boolean;
}

/** 单条凭证的额度展示条目 */
export interface ProviderQuotaEntry {
  /** 关联凭证 id（与 ProviderCredentialMeta.id 对应） */
  credentialId: string;
  /** 凭证备注名（冗余存储，避免展示层再回查凭证列表） */
  label: string;
  status: "ok" | "expired" | "error" | "pending";
  windows: ProviderQuotaWindow[];
  balance?: ProviderQuotaBalance;
  /** 套餐名（"Pro" / "Max5" 等，展示为徽标） */
  planName?: string;
  /** 查询失败 / 过期原因 */
  message?: string;
  updatedAt: number;
}

// ===== Kimi OAuth 设备码登录（与 Rust kimi_oauth 模块结构一一对应）=====

/** 发起设备码登录的结果：展示 user_code 并打开验证地址。
 *  device_code 留在后端会话表，前端只持 sessionId。 */
export interface KimiDeviceAuthInfo {
  sessionId: string;
  userCode: string;
  verificationUri: string;
  /** 带 user_code 参数的完整地址（后端未给时打开 verificationUri） */
  verificationUriComplete?: string;
  /** 设备码有效期（秒；超时提示用） */
  expiresIn: number;
  /** 建议轮询间隔（秒） */
  interval: number;
}

/** 单次轮询结果：pending=等待确认 / slow_down=延长轮询间隔 / success=已保存 /
 *  denied=用户拒绝 / expired=设备码过期（重新发起）/ error=其他错误 */
export interface KimiDevicePollResult {
  status: "pending" | "slow_down" | "success" | "denied" | "expired" | "error";
  message?: string;
  /** HTTP Retry-After 给出的最短等待秒数。 */
  retryAfter?: number;
}

// ===== Codex 用量统计（与 Rust codex 模块结构一一对应）=====

export type CodexServiceTier = "standard" | "fast" | "flex" | "ultrafast";

export type CodexUsageByMode = Partial<Record<CodexServiceTier, {
  requests: number;
  total_tokens: number;
}>>;

export interface CodexModeBreakdown {
  requests: number;
  totalTokens: number;
  modes: CodexUsageByMode;
}

export interface CodexQuotaEstimate {
  low: number;
  center: number;
  high: number;
  official_reference: boolean;
  rollout_samples: number;
}

export interface CodexQuotaScenario {
  samples: number;
  estimate: CodexQuotaEstimate | null;
  backtest: {
    count: number;
    mean_absolute_error: number | null;
    latest: {
      start: number;
      end: number;
      tokens: number;
      predicted: number;
      observed: number;
      training_samples: number;
    };
  } | null;
}

export interface CodexQuotaChange {
  minutes: 300 | 10080 | 43200;
  start: number;
  end: number;
  reset_at: number;
  before_used: number;
  after_used: number;
  requests: number;
  tokens: number;
  session_count: number;
  incomplete: boolean;
  sessions: {
    task_key: string;
    title: string | null;
    requests: number;
    tokens: number;
    cached: number;
    output: number;
  }[];
}

export interface CodexQuotaAnalysis {
  login_period: string;
  changes: CodexQuotaChange[] | null;
  changes_pending_until: number | null;
  plan: string | null;
  fast_reference: number | null;
  windows: {
    minutes: number;
    observed_at: number;
    reset_at: number;
    remaining_pct: number;
    live_observations: number;
    used_changed: boolean;
  }[];
  models: {
    model: string;
    cache_rate: number;
    output_share: number;
    windows: {
      minutes: number;
      standard: CodexQuotaScenario;
      fast: CodexQuotaScenario;
      fast_multiplier: number | null;
    }[];
  }[];
}

/** Codex（OpenAI Codex CLI）速率限制（解析本地 ~/.codex 会话得到） */
export interface CodexRateLimits {
  origin?: "live" | "rollout";
  observed_at?: number;
  login_period?: string;
  /** 套餐类型："plus" / "pro" 等 */
  plan_type: string | null;
  /** 5 小时窗口已用百分比（0-100） */
  primary_pct: number | null;
  /** 5 小时窗口重置时间（毫秒时间戳） */
  primary_reset_at: number | null;
  /** 周窗口已用百分比（0-100） */
  secondary_pct: number | null;
  /** 周窗口重置时间（毫秒时间戳） */
  secondary_reset_at: number | null;
  thirty_day_pct?: number | null;
  thirty_day_reset_at?: number | null;
}

/** Codex 用量快照（get_codex_usage 返回）。
 *  stats / trend 与 z.ai 的 get_stats / get_trend 同构，展示层可直接复用。 */
export interface CodexSnapshot {
  no_local_logs?: boolean;
  rate_limits_error?: string | null;
  stats: Stats;
  trend: TrendPoint[];
  /** 本机已识别的模式，与 trend 共用分桶及用量口径。 */
  mode_usage?: { label: string; modes: CodexUsageByMode }[];
  /** 速率限制（API 中转等无本地限流数据的模式为 null） */
  rate_limits: CodexRateLimits | null;
}

// ===== Claude 用量统计（与 Rust claude 模块结构一一对应）=====

/** Claude（Anthropic Claude Code）订阅额度（OAuth 实时接口获取） */
export interface ClaudeRateLimits {
  /** Local login period, independent of the account and credential. */
  login_period?: string;
  /** 订阅类型："pro" / "max" / "Max 5x" 等（第三方中转模式为 null） */
  plan_type: string | null;
  /** 5 小时会话窗口已用百分比（0-100） */
  primary_pct: number | null;
  /** 5 小时会话窗口重置时间（毫秒时间戳） */
  primary_reset_at: number | null;
  /** 周窗口已用百分比（0-100） */
  secondary_pct: number | null;
  /** 周窗口重置时间（毫秒时间戳） */
  secondary_reset_at: number | null;
  /** Sonnet 模型专属周窗口已用百分比（API 返回该窗口才有值，缺省不渲染） */
  sonnet_weekly_pct?: number | null;
  /** Sonnet 模型专属周窗口重置时间（毫秒时间戳） */
  sonnet_weekly_reset_at?: number | null;
  /** Opus 模型专属周窗口已用百分比（API 返回该窗口才有值，缺省不渲染） */
  opus_weekly_pct?: number | null;
  /** Opus 模型专属周窗口重置时间（毫秒时间戳） */
  opus_weekly_reset_at?: number | null;
  extra_pct?: number | null;
  /** 超额消费已用金额（美元；月度 extra_usage，后端双兼容解析） */
  extra_used?: number | null;
  /** 超额消费上限金额（美元；缺省时只展示已用金额） */
  extra_limit?: number | null;
}

/** Claude 用量快照（get_claude_usage 返回）。
 *  stats / trend 与 z.ai 同构；rate_limits 仅订阅登录的机器上有值。 */
export interface ClaudeSnapshot {
  no_local_logs?: boolean;
  stats: Stats;
  trend: TrendPoint[];
  /** 订阅额度（未登录 claude.ai 订阅 / 第三方中转模式为 null） */
  rate_limits: ClaudeRateLimits | null;
  /** 授权类额度失败提示（OAuth 凭证缺失 / token 失效，用户可自助修复）；
   *  网络类失败不产出该字段（保持静默降级）。旧缓存条目无此字段，可选。 */
  rate_limits_error?: string | null;
}

export interface CopilotQuotaMeter {
  key: "premium_interactions" | "chat" | "completions";
  unlimited: boolean;
  remainingPct: number | null;
  used: number | null;
  total: number | null;
  overage: number | null;
  usageAfterLimit: boolean | null;
  overageAllowed: boolean | null;
  resetsAt: number | null;
  resetDate: string | null;
}

export interface CopilotQuota {
  sampledAt: number;
  /** Random process-local marker, absent when the CLI account cannot be confirmed locally. */
  loginPeriod?: string;
  /** Verified account plan; unknown backend values are omitted rather than passed through. */
  plan?:
    | "free"
    | "individual"
    | "pro"
    | "proPlus"
    | "max"
    | "student"
    | "business"
    | "enterprise";
  usageBased?: boolean;
  /** Explicit CLI account counter. No credit limit or remaining balance is inferred. */
  creditsUsed?: number;
  meters: CopilotQuotaMeter[];
}

/** 本地用量与趋势。字段中不含订阅余额。 */
export interface LocalUsageSnapshot {
  stats: Stats;
  trend: TrendPoint[];
}

// ===== DSH（DeepSeek Harness）用量统计（与 Rust dsh 模块结构一一对应）=====

/** DSH 用量快照（get_dsh_usage 返回）。
 *  stats / trend 与 z.ai 同构（展示层可直接复用 AgentUsagePanel）；
 *  本地采集型无订阅额度窗口，故**不含** rate_limits / rate_limits_error
 *  （额度区在通用面板里自动不渲染）。速度口径由后端置为 generation
 *  （真生成窗口）且 TTFT 有真值，展示层不出现 ≈ 前缀。 */
export type DshSnapshot = LocalUsageSnapshot;

// ===== OpenCode 用量统计（与 Rust opencode 模块结构一一对应）=====

/** OpenCode 用量快照（get_opencode_usage 返回）。
 *  stats / trend 与 z.ai 同构（展示层直接复用 AgentUsagePanel）；
 *  纯本地采集型（~/.local/share/opencode/opencode.db 导入库）**不含**
 *  rate_limits——Go 套餐额度是另一条并列来源，走 get_provider_quota
 *  （provider 仍为 agentId `opencodego`，命令/模块名里的 "opencode" 只是命名）。
 *  速度口径由后端置为 request_average（逐条 assistant 消息的平均），展示层
 *  自动加 ≈ 前缀；缓存率沿用 included 口径——本库归一化时把 cache_read 并进
 *  input_tokens（见 opencode.rs 模块头），故分母用 input 与 Codex 同款。 */
export type OpencodeSnapshot = LocalUsageSnapshot;

// ===== MiniMax Code 用量统计（与 Rust minimaxcode 模块结构一一对应）=====

/** MiniMax Code 用量快照（get_minimaxcode_usage 返回），载荷形状与
 *  OpencodeSnapshot 完全一致，故面板与取数分支直接复用同一套类型与组件。
 *  纯本地采集型（~/.minimax 本地库）**不含** rate_limits——套餐额度是另一条
 *  并列来源，仍走 get_provider_quota("minimax")（provider 是 UI 侧 agent id，
 *  命令/模块名里的 "minimaxcode" 才是后端来源名）。
 *  速度口径由后端置为 request_average（只有整次请求耗时、无 TTFT），展示层
 *  自动加 ≈ 前缀；缓存率沿用 included 口径——本库归一化时把 cache_read 并进
 *  input_tokens（见 minimaxcode.rs 模块头），故分母用 input 与 Codex 同款。 */
export interface MinimaxcodeSnapshot {
  stats: Stats;
  trend: TrendPoint[];
}

// ===== Kimi 用量统计（与 Rust kimi 模块结构一一对应）=====

/** Kimi（Kimi Code CLI）订阅额度（api.kimi.com 实时接口获取） */
export interface KimiRateLimits {
  login_period?: string;
  /** 会员档位（usage.name） */
  plan_type: string | null;
  /** 5 小时窗口已用百分比（0-100） */
  primary_pct: number | null;
  /** 5 小时窗口重置时间（毫秒时间戳） */
  primary_reset_at: number | null;
  /** 周窗口已用百分比（0-100） */
  secondary_pct: number | null;
  /** 周窗口重置时间（毫秒时间戳） */
  secondary_reset_at: number | null;
  /** 加油包剩余额度（boosterWallet.balance.amountLeft） */
  booster_balance: number | null;
  /** 加油包本月已用（boosterWallet.monthlyUsed） */
  booster_monthly_used: number | null;
  /** 月总额度已用百分比（limit_month_total 或 totalQuota） */
  monthly_pct: number | null;
  /** 月总额度重置时间（毫秒时间戳） */
  monthly_reset_at: number | null;
}

/** Kimi 用量快照（get_kimi_usage 返回）。
 *  stats / trend 与 z.ai 同构；rate_limits 仅 OAuth 凭据可用且接口成功时有值，
 *  额度获取失败不阻断统计（rate_limits_error 携带中文原因）。 */
export interface KimiSnapshot {
  no_local_logs?: boolean;
  stats: Stats;
  trend: TrendPoint[];
  /** 订阅额度（无凭据 / 接口失败为 null，原因见 rate_limits_error） */
  rate_limits: KimiRateLimits | null;
  /** 额度接口失败原因（统计仍正常展示） */
  rate_limits_error: string | null;
}

// ===== 多智谱账号切换（与 Rust accounts 模块结构一一对应）=====

/** 账号快照元信息（~/.agenthud/accounts/<id>.account.json 的元数据部分） */
export interface AccountMeta {
  id: string;
  display_name: string;
  email: string | null;
  fingerprint: string;
  /** 创建时间（ms 时间戳） */
  created_at: number;
  /** 最近一次捕获/刷新时间（ms 时间戳） */
  updated_at: number;
  /** 捕获时选中的 Coding Plan provider（ZCode 登录渠道标识；老快照为 null） */
  login_provider: string | null;
  is_current: boolean;
}

/** 当前实时登录账号（解密 ~/.zcode/v2/credentials.json 推断） */
export interface CurrentAccount {
  fingerprint: string;
  email: string | null;
  /** 当前账号匹配到的快照 id（未捕获过为 null） */
  matched_snapshot_id: string | null;
}

/** list_accounts 返回：当前登录 + 快照列表 */
export interface AccountsState {
  current: CurrentAccount | null;
  accounts: AccountMeta[];
}

/** capture_account 返回（updated_existing=true 表示更新了已存在的同账号快照） */
export interface CaptureOutcome {
  account: AccountMeta;
  updated_existing: boolean;
}

/** switch_account 返回 */
export interface SwitchOutcome {
  switched_to: string;
  /** ZCode 是否自动重启成功（false 时提示手动打开） */
  zcode_relaunched: boolean;
}

// ===== 各源本地凭证概览（credential_overview.rs，主窗口凭证与账号页）=====

/** 单个 Agent 源的本地凭证静态概览（只读元信息，绝不含凭证明文） */
export interface CredentialSourceOverview {
  /** 源 id（codex/claude/gemini/grok/kimi/opencode/minimax/dsh） */
  source: string;
  /** 凭证类型："oauth" | "apiKey" | "unknown" */
  kind: string;
  /** 账号标识（email 或账号名；提取不到为 null） */
  account: string | null;
  /** 凭证文件路径（缺失态为该源的预期位置） */
  path: string;
  /** 文件最近修改时间（ms 时间戳；读不到为 null） */
  modified_at: number | null;
  /** 凭证文件是否存在（false → 前端显示「未检测到」） */
  exists: boolean;
  /** 单源提取失败原因（不阻塞其他源；串不含文件内容） */
  error: string | null;
}

/** account_quotas 返回：单个账号快照的订阅额度查询结果 */
export interface AccountQuotaEntry {
  id: string;
  display_name: string;
  email: string | null;
  /** 账号指纹（与额度快照的 account 同一标识，前端据此关联各账号今日增量） */
  fingerprint: string;
  /** 是否当前登录账号（按实时指纹与快照指纹匹配回填） */
  is_current: boolean;
  /** 额度查询结果（失败为 null，原因见 error） */
  quota: QuotaResult | null;
  /** 该账号今日增量 [增量百分比, 今日采样数]（查询失败为 null） */
  today_delta: [number, number] | null;
  /** 查询失败原因（不含 token，后端原样透传） */
  error: string | null;
}

// ===== Agent 动态壁纸（Rust agent_theme 模块 serde camelCase 一一对应）=====

/** 目标 Agent 应用的动态壁纸安装状态（get_agent_theme_state 返回） */
export interface AgentThemeState {
  appId: string;
  installed: boolean;
  appBundlePath: string | null;
  appVersion: string | null;
  /** ZCode 升级后主题失效，需重新安装 */
  needsReinstall: boolean;
  /** 原版备份缺失（还原不可用） */
  backupMissing: boolean;
  /** 目标应用当前是否在运行（安装/还原时 Rust 会先退出它） */
  targetRunning: boolean;
  /** Node.js 是否可用（注入工具链依赖） */
  nodeAvailable: boolean;
  detail: string | null;
}

/**
 * 动态壁纸效果参数（get/set_agent_theme_params 请求体，字段 camelCase）。
 *
 * 注意存储单位：亮度/饱和/遮罩/不透明度类字段存小数（0.4~1.1 等，
 * 与 CSS filter 数值一致），面板滑块的百分比刻度（40~110 等）由前端
 * ÷100/×100 换算（见 ThemePanel 的 toScale/fromScale），不直接落盘。
 */
export interface ThemeParams {
  /** 壁纸亮度（0.4~1.1 小数，前端滑块刻度 40~110） */
  wpBrightness: number;
  /** 壁纸饱和度（0.4~1.4 小数，前端滑块刻度 40~140） */
  wpSaturate: number;
  /** 背景模糊（0~20，px） */
  wpBlur: number;
  /** 全局氛围底不透明度（0~1 小数，前端滑块刻度 0~100，默认 0.25）：
   *  在壁纸之上垫一层主题色半透明底，提升亮壁纸下的文字可读性，热重载生效 */
  baseAlpha: number;
  /** 遮罩浓度（0~0.9 小数，前端滑块刻度 0~90） */
  maskStrength: number;
  /** 文字描边强度（0~1 小数，前端滑块刻度 0~100，默认 0 = 关闭）：
   *  给界面文字补一圈柔和描边增强对比，热重载生效 */
  textShadow: number;
  /** 对话区不透明度（0~1 小数，前端滑块刻度 0~100） */
  panelOpacity: number;
  /** 侧栏不透明度（0~1 小数，前端滑块刻度 0~100） */
  sidebarOpacity: number;
  /** 右栏不透明度（0~1 小数，前端滑块刻度 0~100）：#content 内
   *  除对话列外的全部 data-panel-id 面板 */
  sidebarRightOpacity: number;
  /** 播放速度（0.5~2.0，倍速；仅视频壁纸有意义） */
  playbackRate: number;
  /** 对话内用量统计条字号（9~16 整数 px，默认 10 = 注入模板原写死值）：
   *  经 variables.css 热重载生效，无需重启 ZCode */
  usageFontSize: number;
  /** 对话内用量统计条文字不透明度（0.25~1 小数，前端滑块刻度 25~100，
   *  默认 0.55 = 注入模板原写死值），热重载生效；等待态会更淡一些 */
  usageOpacity: number;
  /** 会话累计条开关（默认 true）：在 ZCode 对话输入框上方固定悬浮当前
   *  会话累计用量（Σ ↑↓⟲×），流式生成时实时显示输出速度与估算增量；
   *  经 variables.css --zbar-usage-session-bar（1/0）热重载生效 */
  usageSessionBar: boolean;
  /** 每轮统计条开关（默认 true）：在 ZCode 每轮对话末尾显示该轮用量
   *  （↑输入 ↓输出 · ⟲缓存读 · ×请求数 · 速度 · TTFT）；经 variables.css
   *  --zbar-usage-turn-bar（1/0）热重载生效 */
  usageTurnBar: boolean;
  /** 输入框额度行开关（默认 true）：在 ZCode 输入框卡片底部外侧显示
   *  独立额度行（5 小时/每周窗口剩余百分比，右对齐小字；空会话页自动
   *  隐藏）；经 variables.css --zbar-usage-quota-bar（1/0）热重载生效 */
  usageQuotaBar: boolean;
  /** 模型速度行开关（默认 true）：在 ZCode 输入框上方显示按模型分组
   *  的速度行（最近值三档变色 + 均/快/慢聚合）；与会话累计条独立控制，
   *  会话累计条关闭时照常显示；经 variables.css
   *  --zbar-usage-model-rows（1/0）热重载生效 */
  usageModelRows: boolean;
  /** 壁纸背景层总开关（默认 true）：关闭后注入侧不再挂载视频/图片壁纸
   *  层（含黑底占位与压暗遮罩），ZCode 背景回到主题纯色氛围底；面板
   *  不透明度等参数与用量统计条等注入功能不受影响，壁纸指向与滤镜参数
   *  照常保留，重新开启即恢复；经 variables.css
   *  --zbar-wallpaper-enabled（1/0）热重载生效（约 1 秒） */
  wallpaperEnabled: boolean;
  /** 当前壁纸指向（未设置为 null）。相对文件名 = wallpapers/ 目录内
   *  文件（如 "default.mp4"）；绝对路径 = 直接引用 */
  wallpaperFile: string | null;
  /** 用户壁纸目录（壁纸库扫描来源之一，绝对路径；未设置为 null） */
  wallpaperDir: string | null;
}

/** 壁纸库条目（list_agent_wallpapers 返回） */
export interface WallpaperEntry {
  /** 唯一标识：默认项为 "default"，其余为绝对路径
   *  （select_agent_wallpaper 的入参口径） */
  path: string;
  /** 文件名（默认项为 default.mp4，展示用专属词条） */
  fileName: string;
  /** "video" | "image" */
  kind: "video" | "image";
  /** 预览源绝对路径：默认项指向 wallpapers/ 的 default.mp4，其余等于
   *  path；经 convertFileSrc 转 asset:// 供预览卡加载（Rust 侧已放行） */
  previewPath: string;
}

/** 安装/还原进度事件负载（zbar://agent-theme-progress） */
export interface AgentThemeProgress {
  appId: string;
  /** precheck/quit/extract/inject/pack/verify/backup/replace/sign/launch/cleanup/done/error */
  stage: string;
  percent: number;
  detail: string | null;
}

// ===== 独立桌面宠物（宠物功能第二阶段，与皮肤注入版互不影响）=====

/**
 * 宠物尺寸档位表（屏高百分比，%）：与 Rust 侧 pet.rs 的 PET_SIZE_LEVEL_PCT
 * 保持一致（档位 1~5，换算结果四舍五入取整）。逻辑 px 只随 DPI 缩放、
 * 不随物理分辨率，改为屏高比例档位后换机器观感一致。各档在典型屏高下
 * 的约略 px：1080p（逻辑高 1080）→ 59/81/108/135/162；1440 逻辑高屏
 * → 79/108/144/180/216。默认档 10% 与 Petdex 官方桌宠默认 110px 观感
 * 接近；上限 15% 为桌宠级视觉分量。运行时常量与换算函数放本模块
 * （纯常量无依赖），供独立宠物窗口壳（pet-main 初始渲染换算 px）与
 * 两处设置卡的档位选择器共用。
 */
export const PET_SIZE_LEVEL_PCT: ReadonlyArray<number> = [5.5, 7.5, 10.0, 12.5, 15.0];

/** 默认档位（10% 屏高；与 Rust 侧 DEFAULT_PET_SIZE_LEVEL 一致） */
export const DEFAULT_PET_SIZE_LEVEL = 3;

/** 默认宠物形象（与 Rust 侧 pet.rs 的 DEFAULT_PET_STYLE 同源：内置
 *  「智谱 Z 娘」，V8 起合法值恒为 custom:<id> 图集形态） */
export const DEFAULT_PET_STYLE = "custom:zhipu-z-niang";

/** 取不到屏幕信息时的兜底逻辑屏高（1080p@100%，与 Rust 侧一致） */
export const PET_SIZE_FALLBACK_SCREEN_H = 1080;

/**
 * 档位 → 显示边长 px（屏高 × 档位百分比，四舍五入取整）：
 * level 越界夹到 1..5；屏高非法（非正/NaN）兜底 1080，换算永不失败。
 * pet-core.js 的 applySize 只消费 px 整数。
 */
export function petSizePx(level: number, screenH: number): number {
  const lv = Math.min(
    Math.max(Math.round(level) || DEFAULT_PET_SIZE_LEVEL, 1),
    PET_SIZE_LEVEL_PCT.length
  );
  const h =
    Number.isFinite(screenH) && screenH > 0 ? screenH : PET_SIZE_FALLBACK_SCREEN_H;
  return Math.round((h * PET_SIZE_LEVEL_PCT[lv - 1]) / 100);
}

/**
 * 桌面宠物配置（get/set_pet_config 的契约，~/.agenthud/pet.json）——宠物
 * 设置的唯一真相源（皮肤页宠物卡读写），注入版与悬浮窗两形态共用。
 */
export interface PetConfig {
  /** 宠物总开关：false = 全关；true 时按 mode 决定形态 */
  enabled: boolean;
  /** 宠物形态："injected" 注入版（默认，渲染在 ZCode 对话页，需已安装
   *  皮肤，参数经 variables.css 热重载）/ "floating" 悬浮窗（独立透明
   *  置顶窗 + 轮询） */
  mode: PetMode;
  /** 宠物形象 id：custom:<id>（V8 起唯一形态，Petdex 图集渲染——
   *  默认 custom:zhipu-z-niang 为内置「智谱 Z 娘」，随安装包分发且
   *  不可删除；用户自定义宠物见 pets 模块） */
  style: string;
  /** 宠物尺寸档位（1~5，默认 3 = 10% 屏高，见 PET_SIZE_LEVEL_PCT）：
   *  悬浮窗边长 = 档位 × 窗口所在屏幕逻辑高（Rust 侧建窗/同步时换算）；
   *  注入版由 variables.css 渲染同口径换算的 px */
  size: number;
  /** 悬浮窗左上角位置（逻辑坐标，拖动结束持久化，重启恢复）；
   *  null = 从未拖动过（默认主显示器右下角）。仅悬浮窗形态消费（注入
   *  版位置存 ZCode 页面 localStorage，不经本字段） */
  pos: [number, number] | null;
}

/** 宠物形态字面量（与 Rust 侧 PET_MODE_INJECTED / PET_MODE_FLOATING 契约一致） */
export type PetMode = "injected" | "floating";

/**
 * 会话悬浮窗配置（get/set_session_hud_config 的契约，
 * ~/.agenthud/session-hud.json）——Session HUD 设置的唯一真相源（皮肤页
 * 「会话悬浮窗」卡读写），窗口高度随会话条数自适应、不持久化。
 */
export interface SessionHudConfig {
  /** 总开关：false = 关窗停轮询；true = 建窗 + 启轮询 */
  enabled: boolean;
  /** 窗口左上角位置（逻辑坐标，拖动结束持久化，重启恢复）；
   *  null = 从未拖动过（默认主显示器右下角、宠物窗默认区域上方） */
  pos: [number, number] | null;
  /** 窗口宽度（逻辑 px）。宽度滑块已移除：本字段转为用户拖拽尺寸
   *  持久化用途（从未拖拽时为默认宽度） */
  width: number;
  /** 窗口高度（逻辑 px）：有值 = 用户拖拽过（自由尺寸模式，内容超高
   *  时会话列表纵向滚动）；null = 从未拖拽（高度按会话条数自适应）。
   *  恢复自适应：配置文件把 height 手改为 null */
  height: number | null;
  /** 字体缩放（0.8~1.4，悬浮窗设置面板字体滑块调节；脏值回退 1.0） */
  fontScale: number;
  /** 窗口不透明度（0.25~1.0，悬浮窗设置面板透明度滑块调节，
   *  悬浮窗内容层 CSS opacity；底色为不透明实色） */
  opacity: number;
  /** 活跃窗口档位（分钟）：5/10/30，0 = 不限（Rust 侧仍有 24h 兜底） */
  windowMinutes: number;
  /** 显示项：数据行（Σ/↑/↓/⟲/×/速度/TTFT 整行；关闭仅保留项目行） */
  showTokens: boolean;
  /** 显示项：模型名 */
  showModel: boolean;
}

// ===== 自定义宠物（第三阶段：Petdex 格式导入）=====

/** 自定义宠物的单状态行配置（Petdex 行 → AgentHUD 七状态映射的落盘形态） */
export interface CustomPetStateDef {
  /** 图集行号（0 起） */
  row: number;
  /** 该状态循环帧数 */
  frames: number;
  /** 每帧停留毫秒；typing 允许数组（按 token 增速三档） */
  frameMs: number | number[];
}

/** 自定义宠物元信息（~/.agenthud/pets/<id>/pet.json，Rust pets 模块契约） */
export interface CustomPetMeta {
  id: string;
  name: string;
  /** "petdex-v1"（8×9）| "petdex-v2"（8×11） */
  format: string;
  cols: number;
  rows: number;
  frameW: number;
  frameH: number;
  /** 图集文件名（sheet.webp / sheet.png） */
  image: string;
  /** 状态行配置（sleeping/idle/working/typing/celebrating，V6 新增
   *  tool_running/failed，V9 新增细分键 thinking/walking——有则直读、
   *  缺不补默认行）。行映射：tool_running←行 1 running-right、
   *  failed←行 5 failed；旧五状态 pet.json 缺键时读取侧补默认行 +
   *  pet-core.js 的缺键回退（tool_running→typing、failed→sleeping、
   *  thinking/walking→working，见 CUSTOM_STATE_FALLBACK）双保险；
   *  细分键只随内置智谱娘 pet.json 分发（启动时元数据升级覆盖到库） */
  states: Record<string, CustomPetStateDef>;
}

/** 自定义宠物渲染资产（get_custom_pet_asset 契约，pet-main 消费） */
export interface CustomPetAsset {
  meta: CustomPetMeta;
  /** 图集 dataUri（data:image/webp;base64,…） */
  dataUri: string;
}

/** 宠物清单项（list_custom_pets 契约，含内置形象，皮肤页选择器消费） */
export interface CustomPetEntry {
  id: string;
  name: string;
  format: string;
  /** idle 行首帧缩略图（64×70 内等比 PNG dataUri；生成失败为空串） */
  thumb: string;
  /** 是否内置形象（智谱娘，id=zhipu-z-niang）：内建分组渲染、无删除
   *  按钮；Rust 侧 delete_custom_pet 对内置 id 同样拒绝（双保险） */
  builtin: boolean;
}

// ===== 项目 / 会话浏览器（与后端 projects 模块结构一一对应）=====

/** 项目内单个 Agent 来源的用量分解 */
export interface AgentBreakdown {
  /** **后端来源名**（非 UI 侧 AgentId）："zcode" | "codex" | "claude" | "cursor"
   *  ∪ 本地读取型注册表来源 "kimi" | "dsh" | "opencode" | "minimaxcode"
   *  （Rust local_agents）。展示元数据由 sourceMeta() 查（OpenCode 的后端来源名
   *  是 "opencode"、MiniMax Code 的是 "minimaxcode"，面板 id 才是
   *  "opencodego" / "minimax"）。 */
  source: string;
  tokens: number;
  requests: number;
  cost_usd: number;
  sessions: number;
}

/** 单个项目聚合（get_projects 返回项）。key 为项目标识（未知项目固定 "__unknown__"） */
export interface ProjectSummary {
  key: string;
  /** 展示路径（未知项目为 null，前端回退 i18n 文案） */
  display_path: string | null;
  is_unknown: boolean;
  total_tokens: number;
  requests: number;
  cost_usd: number;
  sessions: number;
  by_agent: AgentBreakdown[];
}

/** 单个会话摘要（get_project_sessions 返回项） */
export interface SessionSummary {
  session_id: string;
  source: string;
  /** 起止毫秒时间戳 */
  first_at: number;
  last_at: number;
  /** 墙钟时长（毫秒，可能为 0 = 无法解析） */
  wall_duration_ms: number;
  /** 会话内出现过的模型 id 列表 */
  models: string[];
  input_tokens: number;
  output_tokens: number;
  cache_read_tokens: number;
  cache_write_tokens: number;
  requests: number;
  cost_usd: number;
  /** 会话级平均输出速度 tok/s（源无耗时数据为 null，如 codex） */
  speed_tps: number | null;
  /** 会话速度口径标记（与 Stats 的 speedQuality 契约一致）：
   *  request_average = 请求平均近似值，界面带 ≈ 前缀；generation 不带；
   *  无速度为 null。注意 Rust SessionSummary 未启用 serde rename_all，
   *  JSON 字段名为 snake_case，与相邻的 speed_tps/ttft_ms 同形态。 */
  speed_quality: SpeedQuality | null;
  /** 会话级平均首字延迟 ms（仅 zcode 有 TTFT 数据，其余源为 null） */
  ttft_ms: number | null;
}

/** 会话分页结果 */
export interface SessionsPage {
  total: number;
  items: SessionSummary[];
}

// ===== 请求日志（主窗口「请求日志」页，与 Rust request_logs.rs 一一对应）=====

/** 请求日志页的数据范围：local = 仅本机；all = 本机 + 其他设备（与总览页
 *  OverviewScope 同款取值与持久化键，zbar-dashboard-scope）。「all」需已启用
 *  多设备同步；远端不可达 / 旧服务端 404 时后端降级为纯本机口径并在
 *  failed_sources 里给 "remote" 弱提示。 */
export type RequestLogScope = "local" | "all";

/** 请求日志的**后端来源名**（get_request_logs / get_request_log_models 的 agent
 *  参数）。注意它与 UI 侧 AgentId 是两个域：UI `zai` → `zcode`、
 *  `opencodego` → `opencode`、`minimax` → `minimaxcode`（与 sync.rs 的上传来源名
 *  同值，见 src/dashboard/compare/model.ts 的 remoteSource 映射）。 */
export type RequestLogSource =
  | "zcode"
  | "codex"
  | "claude"
  | "kimi"
  | "copilot"
  | "gemini"
  | "dsh"
  | "opencode"
  | "minimaxcode";

/** 一行请求级明细（一次模型请求） */
export interface RequestLogRow {
  /** 本机 Codex 日志中该轮次的请求模式。 */
  service_tier?: CodexServiceTier;
  source: RequestLogSource;
  /** 请求开始时间（毫秒时间戳） */
  started_at: number;
  model_id: string;
  provider_id: string;
  input_tokens: number;
  output_tokens: number;
  cache_read_tokens: number;
  cache_write_tokens: number;
  reasoning_tokens: number;
  /** 后端 computed_total_tokens 口径的总量 */
  total_tokens: number;
  /** 按本机价格表逐行折算（无价格模型为 0） */
  cost_usd: number;
  cost_cny: number;
  /** 会话 id（老库无该列 / 无会话维度为 null） */
  session_id: string | null;
  /** 项目（能低成本拿到的来源才给） */
  project: string | null;
  /** 请求耗时 ms（来源库真实值；导入器会从会话日志取证回填，`timing_estimated`
   *  为 true 表示请求起点是推断的、整段耗时带近似成分）。无该列 / NULL / 0 为
   *  null，界面显示灰化「—」。 */
  duration_ms: number | null;
  /** 首字延迟 ms（zcode / dsh 有真实数据；Claude 等导入库由导入器从会话日志
   *  取证回填，见 `timing_estimated`）。无数据为 null，界面显示灰化「—」。 */
  ttft_ms: number | null;
  /** 后端校验的单笔输出速度 tok/s，缺少有效计时时为 null。 */
  speed_tps?: number | null;
  /** 速度口径质量标记（与 SpeedQuality 契约一致）：request_average = 请求
   *  平均近似，界面带 ≈ 前缀；generation = 真实生成窗口。无速度为 null。 */
  speed_quality?: SpeedQuality | null;
  /** 本机 ZCode 工具轮在缺少完整流式证据时的数据库首字估算。 */
  first_token_estimated_tps?: number;
  /** 远端行的设备 id（「全部设备」口径下从服务端明细带回；本机行无该字段）。
   *  远端行的耗时 / 首字 / 速度 / 状态取自服务端明细，服务端版本较低、不返回这些字段时为 null。 */
  device?: string;
  /** 稳定行键（后端下发，React key 直接使用）：同一行刷新前后键不变。
   *  本机行 = "{source}|{来源库行 id}"；远端行 = "{source}|{device_id}|{local_rowid}"。 */
  row_key: string;
  /** 请求状态（后端归一后仅 completed / cancelled / error；未知或进行中为
   *  null）。日志页的状态列展示成功、失败、中断和重试。 */
  status?: "completed" | "cancelled" | "error" | null;
  /** 最终失败的错误码，或最近一次重试的错误码。 */
  error_code?: string | null;
  /** 这条请求之前失败的尝试次数。 */
  retry_count?: number;
  /** 请求起点是从会话日志推断的（true 时耗时 / 首字为近似值，界面带 ≈）。 */
  timing_estimated?: boolean;
}

/** 请求日志的全范围汇总（当前筛选条件下的指标卡数据；不是当前页聚合）。
 *  缓存命中率口径分源：included 源（zcode/codex/dsh/opencode/minimaxcode）
 *  输入已含缓存读，分母 = Σinput；separate 源（claude/kimi）缓存读写单独成列，
 *  分母 = Σinput + Σcache_read + Σcache_write。分母为 0 为 null。 */
export interface RequestLogSummary {
  requests: number;
  /** 按模型分组逐组乘价求和（无价格模型贡献 0） */
  cost_usd: number;
  /** 同上 × 当前汇率 */
  cost_cny: number;
  input_tokens: number;
  output_tokens: number;
  cache_read_tokens: number;
  cache_write_tokens: number;
  total_tokens: number;
  /** 0-1；分母为 0 为 null（界面显示「—」） */
  cache_hit_rate: number | null;
}

/** 请求日志分页结果 */
export interface RequestLogsPage {
  total: number;
  rows: RequestLogRow[];
  /** 当前筛选条件下的全范围汇总（指标卡） */
  summary: RequestLogSummary;
  /** 本次查询**打开 / 查询失败**被跳过的来源名（库不存在 = 未安装 / 未用过，
   *  属正常 0 条，不在这里）。total > 0 时页面用它弱提示「数据可能不完整」。 */
  failed_sources: string[];
}

/** 模型筛选下拉项：区间内出现过的模型 + 请求条数（上限 100） */
export interface RequestLogModelCount {
  model_id: string;
  count: number;
}

// ===== 会话页（实时会话账本 + 上下文健康）=====

/** Local tool events. A missing endpoint must not be read as zero duration. */
export interface SessionToolCall {
  name: string | null;
  started_at: number | null;
  ended_at: number | null;
  failed: boolean;
}

/** Claude Code Read returned-content comparison; aggregate counts only. */
export interface SessionReadComparison {
  comparable_samples: number;
  same_content: number;
  changed_content: number;
  partial: boolean;
}

export interface SessionToolFeed {
  calls: SessionToolCall[];
  partial: boolean;
  /** Present only for local Claude Code; absent for unsupported sources. */
  read_comparison?: SessionReadComparison;
}

/** Target supplied by the desktop when a specific task notice is opened. */
export interface TaskReminder {
  source: "codex" | "claude";
  task_key: string | null;
  time: number | null;
  /** Set only by the local quota cockpit when opening a matched session. */
  quota_end?: number;
}

/** Estimated USD/CNY amount for one full-window cost component. */
export interface TaskCostAmount {
  usd: number;
  cny: number;
}

/** Known local-price estimate split; omitted when the backend has no priced rows. */
export interface TaskCostBreakdown {
  non_cache_input: TaskCostAmount;
  cache_read: TaskCostAmount;
  cache_write: TaskCostAmount;
  output: TaskCostAmount;
}

export interface TaskModel {
  model_id: string;
  requests: number;
  total_tokens: number;
  cost_usd: number;
  cost_cny: number;
  unpriced_requests: number;
  retries: number;
  /** Optional for older IPC payloads; never synthesize zeroes when absent. */
  cost_breakdown?: TaskCostBreakdown;
}

/** One of the latest 100 requests shown in the task timeline. New accounting
 * fields are optional so payloads from an older IPC backend still render. */
export interface TaskRequest {
  row_key: string;
  ts: number;
  model_id: string;
  input: number;
  output: number;
  cache_read?: number;
  retry_count?: number;
  cost_usd?: number | null;
  cost_cny?: number | null;
  /** Present only on top_requests when a valid per-request split is available. */
  cost_breakdown?: TaskCostBreakdown;
  status: "completed" | "error" | "cancelled" | null;
}

/** Full-window requests with retry_count > 0; their full cost is counted once. */
export interface TaskRetryStats {
  requests: number;
  retries: number;
  cost_usd: number;
  cost_cny: number;
  unpriced_requests: number;
}

export interface TaskPhase {
  start: number;
  end: number;
  samples: number;
  mean_prompt: number;
  cache_ratio: number | null;
}

export interface TaskInsights {
  failures: number;
  unpriced_failures: number;
  failed_usd: number;
  failed_cny: number;
  last_failure: TaskRequest | null;
  switches: number;
  last_switch: [TaskRequest, TaskRequest] | null;
  phases: [TaskPhase, TaskPhase] | null;
}

/** 一个会话的账本行：同来源同 session_id 的全部请求聚合（窗口内）。
 *  单个会话的累计值覆盖整个查询窗口，不是只算"活跃那几分钟"。 */
export interface LiveSession {
  insights?: TaskInsights;
  task_key?: string;
  task_models?: TaskModel[];
  unpriced_requests: number;
  parent_session_id?: string;
  parent_missing: boolean;
  recent_requests?: TaskRequest[];
  /** Up to three highest known positive request costs across the full window;
   * absent on older IPC payloads. */
  top_requests?: TaskRequest[];
  /** Absent on older IPC payloads; always present on modern sessions. */
  retry_stats?: TaskRetryStats;
  title: string | null;
  points: ContextPoint[];
  source: RequestLogSource;
  /** 会话 id；来源库没有该列（老库 / 部分 CLI）时为空串，界面显示「未标注会话」 */
  session_id: string;
  project: string | null;
  /** 最近一次请求的模型 */
  model_id: string;
  started_at: number;
  last_at: number;
  requests: number;
  input_tokens: number;
  output_tokens: number;
  cache_read_tokens: number;
  cache_write_tokens: number;
  total_tokens: number;
  cost_usd: number;
  cost_cny: number;
  /** 最近一次请求的 prompt 侧 token（≈ 当前上下文占用） */
  context_last: number;
  context_peak: number;
  /** 水位骤降次数（≡ 上下文被压缩 / 清空；由后端从水位序列推断） */
  compactions: number;
  /** 会话内缓存命中率（0-1；分母为 0 为 null） */
  cache_hit_rate: number | null;
  /** 会话内按输出加权的平均输出速度（tok/s；无样本为 null） */
  speed_tps: number | null;
  avg_ttft_ms: number | null;
  /** running = 最近 3 分钟内有请求；idle = 窗口内活跃过但已停 */
  state: "running" | "idle";
  /** 模型上下文窗口（只收录已知值；未收录为 null，界面不画占比） */
  context_limit: number | null;
}

/** 实时会话账本的一次取数结果 */
export interface SessionFeed {
  versions?: string[];
  day_start?: number;
  include_tasks: boolean;
  sessions: LiveSession[];
  /** 查询失败的来源名（库损坏 / 权限；未安装不算） */
  failed_sources: string[];
  /** 取数时刻（毫秒） */
  generated_at: number;
  /** 本次生效的窗口小时数（后端夹取后的真实值） */
  window_hours: number;
}

/** 上下文曲线上的一个点（一次请求） */
export interface ContextPoint {
  ts: number;
  /** 这一轮模型看到的上下文（prompt 侧 token） */
  prompt_tokens: number;
  output_tokens: number;
  /** 这一轮的缓存读占比（0-1；无有效分母为 null） */
  cache_ratio: number | null;
  model_id: string;
}

/** 「等价花费」参考模型折算结果：同一组 token 在各参考模型上的估算价。
 *  参考价来自编译期内置表（public/pricing-defaults.json），与用户本地价格表无关；
 *  未命中内置表的参考模型不会出现在结果里。 */
export interface EquivalentCost {
  model_id: string;
  usd: number;
  /** 同 USD × 当前汇率 */
  cny: number;
}

/** 内置参考价表里的一个模型（「等价花费」的选择器用；单价为 USD / 百万 token） */
export interface ReferenceModel {
  model_id: string;
  input: number;
  output: number;
  cache_read: number;
}

/** 参考价表（「等价花费」选择器用）：合并后的模型清单 + 在线表新鲜度。
 *  合并顺序 = 编译期快照 ← models.dev 在线缓存 ← 本地价格表（后者覆盖前者）。 */
export interface ReferenceTable {
  models: ReferenceModel[];
  /** models.dev 在线表最近抓取时间（ms）；null = 从未同步成功，当前只有内置快照 */
  fetched_at: number | null;
}
