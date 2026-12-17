// 跨设备数据合并的公共工具：本地 stats/cost/trend 与远端 RemoteUsage 合并。
// 抽自 StatsPanel，供 StatsPanel / ReportPanel 共用。

import type {
  CostResult,
  Currency,
  ModelPrice,
  ModelStat,
  OverallStat,
  PricingConfig,
  RemoteModelStat,
  RemoteOverall,
  RemoteUsage,
  RemoteTrendBucket,
  Stats,
  TrendBucket,
  TrendPoint,
  TrendPointModel,
} from "./types";
import { lookupPrice } from "./modelName";

/** 空的同步结果不应让仅有订阅额度的面板显示零花费。 */
export function hasRemoteUsage({ overall }: RemoteUsage): boolean {
  return overall.requests > 0 || overall.total_tokens > 0;
}

export function remoteTrendMatchesOverall({ overall, trend }: RemoteUsage): boolean {
  if (overall.incomplete) return true;
  return trend.reduce((sum, point) => sum + point.requests, 0) === overall.requests &&
    trend.reduce((sum, point) => sum + point.total_tokens, 0) === overall.total_tokens;
}

const USAGE_SUM_FIELDS = [
  "requests", "input_tokens", "output_tokens", "cache_read_tokens",
  "cache_write_tokens", "reasoning_tokens", "total_tokens",
] as const;

/** Fold disjoint exact hourly responses into local dates for the usage report. */
export function mergeRemoteUsageDays(
  fromMs: number, toMs: number, chunks: RemoteUsage[],
): RemoteUsage {
  const overall: RemoteOverall = {
    requests: 0, input_tokens: 0, output_tokens: 0, cache_read_tokens: 0,
    cache_write_tokens: 0, reasoning_tokens: 0, total_tokens: 0,
  };
  const byModel = new Map<string, RemoteModelStat>();
  const days = new Map<number, RemoteTrendBucket>();
  for (const chunk of chunks) {
    for (const key of USAGE_SUM_FIELDS) overall[key] += chunk.overall[key] ?? 0;
    if (chunk.overall.incomplete) overall.incomplete = true;
    for (const model of chunk.by_model) {
      const key = JSON.stringify([model.source, model.provider_id, model.model_id]);
      const previous = byModel.get(key);
      if (!previous) byModel.set(key, { ...model });
      else for (const field of USAGE_SUM_FIELDS) previous[field] += model[field] ?? 0;
    }
    for (const { bucket, startMs } of resolveRemoteHourBuckets(chunk)) {
      if (startMs >= chunk.to_ms || startMs + 3_600_000 <= chunk.from_ms) continue;
      const date = new Date(Math.max(chunk.from_ms, startMs));
      date.setHours(0, 0, 0, 0);
      const day = date.getTime();
      const point = days.get(day) ?? { label: String(day), by_model: [], total_tokens: 0, requests: 0 };
      point.requests += bucket.requests;
      point.total_tokens += bucket.total_tokens;
      for (const model of bucket.by_model) point.by_model.push(model);
      days.set(day, point);
    }
  }
  return {
    from_ms: fromMs,
    to_ms: toMs,
    overall,
    by_model: [...byModel.values()],
    trend: [...days.entries()].sort(([a], [b]) => a - b).map(([, day]) => day),
  };
}

/** 单个模型的花费（按 input/output/cache_read 三段计价，价格表只存美元价）。
 * 人民币花费 = 美元花费 × fxRate（汇率每日自动更新，实时折算）。
 * 价格表无该模型 → 返回 0。input 已减去 cache_read 部分（避免重复计费）。
 * 精确 miss 时按「小写 + 点号归一」兜底重查（与后端 cost_for 同款口径：
 * 手输 claude-sonnet-4.5 与 db 落盘 claude-sonnet-4-5 视为同一模型）。 */
export function modelCost(
  modelId: string,
  inputTokens: number,
  outputTokens: number,
  cacheReadTokens: number,
  pricing: PricingConfig,
  currency: Currency,
  fxRate: number,
  source = "zcode",
  cacheWriteTokens = 0
): number {
  const lookup = (p: ModelPrice) => {
    const separate = source === "claude" || source === "kimi";
    const nonCacheInput = Math.max(0, separate ? inputTokens : inputTokens - cacheReadTokens - cacheWriteTokens);
    const usd =
      (nonCacheInput * p.input +
        outputTokens * p.output +
        cacheReadTokens * p.cache_read + cacheWriteTokens * (p.cache_write ?? p.input)) /
      1_000_000;
    return currency === "cny" ? usd * fxRate : usd;
  };
  const exact = pricing.usd[modelId];
  if (exact) return lookup(exact);
  // 兜底查找与 hasPositivePrice/主窗口 PricingPage 共用同一实现（原窄窗
  // PricingPanel 已随二期减负移除）：小写+点号归一之外还剔除不可见字符
  // （身份折叠域同款），避免隐藏字符变体代表行查不到价
  const hit = lookupPrice(pricing.usd, modelId);
  if (hit) return lookup(hit);
  return 0;
}

/** 把远端 RemoteUsage 转成 Stats 结构（仅远端时用） */
export function remoteToStats(r: RemoteUsage): Stats {
  return {
    from_ms: r.from_ms,
    to_ms: r.to_ms,
    overall: {
      requests: r.overall.requests,
      input_tokens: r.overall.input_tokens,
      output_tokens: r.overall.output_tokens,
      cache_read_tokens: r.overall.cache_read_tokens,
      cache_write_tokens: r.overall.cache_write_tokens,
      reasoning_tokens: r.overall.reasoning_tokens,
      total_tokens: r.overall.total_tokens,
    },
    by_model: r.by_model.map((m) => ({
      model_id: m.model_id,
      provider_id: m.provider_id,
      requests: m.requests,
      input_tokens: m.input_tokens,
      output_tokens: m.output_tokens,
      cache_read_tokens: m.cache_read_tokens,
      cache_write_tokens: m.cache_write_tokens,
      reasoning_tokens: m.reasoning_tokens,
      total_tokens: m.total_tokens,
    })),
    earliest_ms: null,
    latest_ms: null,
  };
}

/** 仅远端时算花费（远端不含 cost，前端用 pricing 自算；双货币一次算齐） */
export function computeRemoteCost(
  r: RemoteUsage,
  pricing: PricingConfig,
  fxRate: number
): CostResult {
  const perModel = (currency: Currency) =>
    r.by_model.map((m) => ({
      model_id: m.model_id,
      cost: modelCost(
        m.model_id,
        m.input_tokens,
        m.output_tokens,
        m.cache_read_tokens,
        pricing,
        currency,
        fxRate, m.source, m.cache_write_tokens ?? ((m.source === "claude" || m.source === "kimi") ? Math.max(0, m.total_tokens - m.input_tokens - m.output_tokens - m.cache_read_tokens) : 0)
      ),
    }));
  const cny = perModel("cny");
  const usd = perModel("usd");
  return {
    total_cny: cny.reduce((s, x) => s + x.cost, 0),
    total_usd: usd.reduce((s, x) => s + x.cost, 0),
    per_model_cny: cny,
    per_model_usd: usd,
  };
}

/** 模型身份二元键：长度前缀使任意 provider/model 字符串组合都不碰撞。 */
function modelIdentityKey(providerId: string, modelId: string): string {
  return `${providerId.length}:${providerId}${modelId}`;
}

/** 合并本地 stats + 远端 usage → 汇总 stats */
export function mergeStats(local: Stats, remote: RemoteUsage): Stats {
  // 速度/TTFT 及其口径字段只在本地库有耗时数据：合并远端 token 后保留本地
  // 口径（远端无耗时字段，分子/分母/样本数/质量标记均不参与合并，均值/最快
  // 值仍代表本机样本，远端 Token 不进入任何速度权重——远端输出再多也不改
  // 本机 avg_tps；仅远端才有的模型不凭远端输出构造速度）
  const addOverall = (a: OverallStat, b: RemoteUsage["overall"]): OverallStat => ({
    requests: a.requests + b.requests,
    input_tokens: a.input_tokens + b.input_tokens,
    output_tokens: a.output_tokens + b.output_tokens,
    cache_read_tokens: a.cache_read_tokens + b.cache_read_tokens,
    cache_write_tokens: a.cache_write_tokens + b.cache_write_tokens,
    reasoning_tokens: a.reasoning_tokens + b.reasoning_tokens,
    total_tokens: a.total_tokens + b.total_tokens,
    avg_tps: a.avg_tps ?? null,
    max_tps: a.max_tps ?? null,
    avg_ttft_ms: a.avg_ttft_ms ?? null,
    speedOutputTokens: a.speedOutputTokens,
    speedGenerationMs: a.speedGenerationMs,
    speedSampleCount: a.speedSampleCount,
    ttftSampleCount: a.ttftSampleCount,
    speedQuality: a.speedQuality,
  });

  // by_model 按 model_id+provider_id 合并相加。本地行 spread 保留全部速度
  // 契约字段；远端行只叠加 token/请求（速度字段不动），远端独有模型不带速度。
  const merged = new Map<string, ModelStat>();
  for (const m of local.by_model) {
    // 本机速度权重快照：request_average 行折叠时按输出 Token 加权，而本行
    // output_tokens 马上会被远端 Token 叠加——合并动它之前冻结本机值供折叠
    // 用（localSpeedWeightTokens，语义见 types.ts）。已有快照的行（合并结果
    // 再次作为本地输入，如持久缓存的就是合并结果）保留最初快照，不得把已
    // 叠加远端 Token 的 output_tokens 二次固化。generation 行不写：其折叠
    // 权重是 speedOutputTokens/speedGenerationMs 分子分母，与 Token 无关。
    const row = { ...m };
    if (
      row.speedQuality === "request_average" &&
      row.localSpeedWeightTokens == null
    ) {
      row.localSpeedWeightTokens = row.output_tokens;
    }
    merged.set(modelIdentityKey(m.provider_id, m.model_id), row);
  }
  for (const m of remote.by_model) {
    const k = modelIdentityKey(m.provider_id, m.model_id);
    const ex = merged.get(k);
    if (ex) {
      ex.requests += m.requests;
      ex.input_tokens += m.input_tokens;
      ex.output_tokens += m.output_tokens;
      ex.cache_read_tokens += m.cache_read_tokens;
      ex.cache_write_tokens += m.cache_write_tokens;
      ex.reasoning_tokens += m.reasoning_tokens;
      ex.total_tokens += m.total_tokens;
    } else {
      merged.set(k, {
        model_id: m.model_id,
        provider_id: m.provider_id,
        requests: m.requests,
        input_tokens: m.input_tokens,
        output_tokens: m.output_tokens,
        cache_read_tokens: m.cache_read_tokens,
        cache_write_tokens: m.cache_write_tokens,
        reasoning_tokens: m.reasoning_tokens,
        total_tokens: m.total_tokens,
      });
    }
  }
  // 按 total_tokens 降序
  const by_model = Array.from(merged.values()).sort(
    (a, b) => b.total_tokens - a.total_tokens
  );

  return {
    from_ms: local.from_ms,
    to_ms: local.to_ms,
    overall: addOverall(local.overall, remote.overall),
    by_model,
    earliest_ms: local.earliest_ms,
    latest_ms: local.latest_ms,
    // 当前模型取本机最新记录（远端设备的使用不在本机体现）
    current_model: local.current_model ?? null,
  };
}

/** 合并花费：本地 cost + 远端（用 pricing 自算；双货币一次算齐） */
export function mergeCost(
  local: CostResult | null,
  remote: RemoteUsage,
  pricing: PricingConfig,
  fxRate: number
): CostResult {
  const base = local ?? {
    total_cny: 0,
    total_usd: 0,
    per_model_cny: [],
    per_model_usd: [],
  };
  const cnyExtra = remote.by_model.map((m) => ({
    model_id: m.model_id,
    cost: modelCost(
      m.model_id,
      m.input_tokens,
      m.output_tokens,
      m.cache_read_tokens,
      pricing,
      "cny",
      fxRate, m.source, m.cache_write_tokens ?? ((m.source === "claude" || m.source === "kimi") ? Math.max(0, m.total_tokens - m.input_tokens - m.output_tokens - m.cache_read_tokens) : 0)
    ),
  }));
  const usdExtra = remote.by_model.map((m) => ({
    model_id: m.model_id,
    cost: modelCost(
      m.model_id,
      m.input_tokens,
      m.output_tokens,
      m.cache_read_tokens,
      pricing,
      "usd",
      fxRate, m.source, m.cache_write_tokens ?? ((m.source === "claude" || m.source === "kimi") ? Math.max(0, m.total_tokens - m.input_tokens - m.output_tokens - m.cache_read_tokens) : 0)
    ),
  }));
  return {
    total_cny:
      base.total_cny + cnyExtra.reduce((s, x) => s + x.cost, 0),
    total_usd:
      base.total_usd + usdExtra.reduce((s, x) => s + x.cost, 0),
    per_model_cny: [...base.per_model_cny, ...cnyExtra],
    per_model_usd: [...base.per_model_usd, ...usdExtra],
  };
}

interface ResolvedRemoteLabel {
  label: string;
  /** 远端完整时间对应的本地自然日；旧版短标签没有日期时为 null。 */
  dayKey: string | null;
  /** 完整时间/时间戳的绝对毫秒；旧版无日期短标签为 null。 */
  ms: number | null;
}

const LEGACY_HOUR_LABEL = /^(?:[01]\d|2[0-3]):00$/;
const LEGACY_DAY_LABEL = /^(0[1-9]|1[0-2])-(0[1-9]|[12]\d|3[01])$/;
const ISO_TIMESTAMP_WITH_ZONE =
  /^(\d{4})-(\d{2})-(\d{2})[Tt](\d{2}):(\d{2})(?::(\d{2})(?:\.(\d+))?)?(?:[Zz]|([+-])(\d{2}):?(\d{2}))$/;

function pad2(value: number): string {
  return String(value).padStart(2, "0");
}

function localDaysInMonth(year: number, month: number): number {
  if (month === 2) {
    const leap = year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0);
    return leap ? 29 : 28;
  }
  return [31, 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31][month - 1] ?? 0;
}

function resolvedFromDate(date: Date, bucket: TrendBucket): ResolvedRemoteLabel {
  const mm = pad2(date.getMonth() + 1);
  const dd = pad2(date.getDate());
  return {
    label: bucket === "hour" ? `${pad2(date.getHours())}:00` : `${mm}-${dd}`,
    dayKey: `${date.getFullYear()}-${mm}-${dd}`,
    ms: date.getTime(),
  };
}

/** 解析远端桶 label：旧版短标签严格按粒度校验，绝不交给 Date.parse；
 * 时间戳 / ISO 必须带时区且日期时间、可表示范围合法。 */
function resolveRemoteLabel(
  msStr: string,
  bucket: TrendBucket
): ResolvedRemoteLabel | null {
  if (bucket === "hour" && LEGACY_HOUR_LABEL.test(msStr)) {
    return { label: msStr, dayKey: null, ms: null };
  }
  if (bucket === "day" && LEGACY_DAY_LABEL.test(msStr)) {
    const [month, day] = msStr.split("-").map(Number);
    // 02-29 合法；年份未知时用闰年校验月日的最大可能范围。
    if (day <= localDaysInMonth(2024, month)) {
      return { label: msStr, dayKey: null, ms: null };
    }
    return null;
  }
  if (/^\d+$/.test(msStr)) {
    const numeric = Number(msStr);
    if (!Number.isFinite(numeric) || numeric <= 0) return null;
    const ms =
      numeric < 1_000_000_000_000 ? numeric * 1000 : numeric;
    if (!Number.isFinite(ms)) return null;
    const date = new Date(ms);
    if (Number.isNaN(date.getTime())) return null;
    return resolvedFromDate(date, bucket);
  }
  const iso = ISO_TIMESTAMP_WITH_ZONE.exec(msStr);
  if (!iso) return null;
  const year = Number(iso[1]);
  const month = Number(iso[2]);
  const day = Number(iso[3]);
  const hour = Number(iso[4]);
  const minute = Number(iso[5]);
  const second = iso[6] ? Number(iso[6]) : 0;
  const fraction = iso[7]
    ? Number(iso[7].slice(0, 3).padEnd(3, "0"))
    : 0;
  if (
    month < 1 ||
    month > 12 ||
    day < 1 ||
    day > localDaysInMonth(year, month) ||
    hour > 23 ||
    minute > 59 ||
    second > 59
  ) {
    return null;
  }
  let offsetMs = 0;
  if (iso[8]) {
    const offsetHour = Number(iso[9]);
    const offsetMinute = Number(iso[10]);
    if (offsetHour > 23 || offsetMinute > 59) return null;
    offsetMs =
      (iso[8] === "-" ? -1 : 1) *
      (offsetHour * 60 + offsetMinute) *
      60_000;
  }
  const utc = new Date(0);
  utc.setUTCFullYear(year, month - 1, day);
  utc.setUTCHours(hour, minute, second, fraction);
  const utcMs = utc.getTime();
  if (!Number.isFinite(utcMs)) return null;
  const ms = utcMs - offsetMs;
  if (!Number.isFinite(ms) || ms < 0) return null;
  const date = new Date(ms);
  if (Number.isNaN(date.getTime())) return null;
  return resolvedFromDate(date, bucket);
}

/** 把远端桶的时间 label 转成本地时区 label，与本地 trend 的 label 对齐。
 * 旧版 "HH:00" / "MM-DD" 只接受对应粒度且合法的短标签；新版 ISO（含时区）
 * 与正秒/毫秒时间戳按本地时区格式化。无效或错粒度返回 null。 */
export function msToLocalLabel(msStr: string, bucket: TrendBucket): string | null {
  return resolveRemoteLabel(msStr, bucket)?.label ?? null;
}

const HOUR_MS = 3_600_000;
/** 服务端 /usage 最大查询窗口 400 天；旧版无日期小时标签仅在该原始范围内还原。 */
const MAX_REMOTE_HOUR_WINDOW_MS = 400 * 86_400_000;
/** UTC 起点向下对齐后，满 400 天且起点非整点的窗口最多产生 1 个额外小时桶。 */
const MAX_REMOTE_HOUR_CANDIDATES = 400 * 24 + 1;

interface ParsedRemoteHour {
  bucket: RemoteTrendBucket;
  startMs: number | null;
  label: string;
}

/** 旧版 HH:00 只有本地小时、没有日期；稀疏缺锚点时以下匹配是按顺序的推断，
 * 不保证唯一。按有序 trend 在该段候选小时里匹配：
 * - 无前锚点（无锚或仅有后锚点）：从后向前取最晚匹配（旧“当天”口径）；
 * - 仅有前锚点：从已知时刻向前取紧随其后的最早匹配，避免推到窗口末端；
 * - 两个锚点之间：沿用后向贪心，保持严格有序的稳定策略。
 * 每个标签最多还原一次；缺少匹配或超过候选上限的标签直接跳过。 */
function resolveLegacyHourRun(
  items: ReadonlyArray<{ bucket: RemoteTrendBucket; label: string }>,
  alignedFrom: number,
  toMs: number,
  prevAnchor: number | null,
  nextAnchor: number | null
): Array<{ bucket: RemoteTrendBucket; startMs: number }> {
  const lower =
    prevAnchor === null ? alignedFrom : Math.max(alignedFrom, prevAnchor + 1);
  const first = Math.ceil(lower / HOUR_MS) * HOUR_MS;
  const upper = nextAnchor === null ? toMs : Math.min(toMs, nextAnchor);
  if (!Number.isFinite(first) || !Number.isFinite(upper) || upper <= first) {
    return [];
  }
  const count = Math.ceil((upper - first) / HOUR_MS);
  if (!Number.isFinite(count) || count <= 0 || count > MAX_REMOTE_HOUR_CANDIDATES) {
    return [];
  }
  const startsByHour: number[][] = Array.from({ length: 24 }, () => []);
  for (let i = 0; i < count; i++) {
    const start = first + i * HOUR_MS;
    const date = new Date(start);
    if (Number.isNaN(date.getTime())) continue;
    startsByHour[date.getHours()].push(start);
  }
  if (prevAnchor !== null && nextAnchor === null) {
    const resolved: Array<{ bucket: RemoteTrendBucket; startMs: number }> = [];
    let cursor = first;
    for (const item of items) {
      const hour = Number(item.label.slice(0, 2));
      if (!Number.isInteger(hour) || hour < 0 || hour > 23) continue;
      const starts = startsByHour[hour];
      let low = 0;
      let high = starts.length;
      while (low < high) {
        const mid = (low + high) >> 1;
        if (starts[mid] < cursor) low = mid + 1;
        else high = mid;
      }
      if (low >= starts.length) continue;
      const startMs = starts[low];
      resolved.push({ bucket: item.bucket, startMs });
      cursor = startMs + HOUR_MS;
    }
    return resolved;
  }
  const resolved: Array<{ bucket: RemoteTrendBucket; startMs: number } | null> =
    new Array(items.length).fill(null);
  let cursor = upper;
  for (let i = items.length - 1; i >= 0; i--) {
    const item = items[i];
    const hour = Number(item.label.slice(0, 2));
    if (!Number.isInteger(hour) || hour < 0 || hour > 23) continue;
    const starts = startsByHour[hour];
    let low = 0;
    let high = starts.length;
    while (low < high) {
      const mid = (low + high) >> 1;
      if (starts[mid] < cursor) low = mid + 1;
      else high = mid;
    }
    if (low === 0) continue;
    const startMs = starts[low - 1];
    resolved[i] = { bucket: item.bucket, startMs };
    cursor = startMs;
  }
  return resolved.filter(
    (item): item is { bucket: RemoteTrendBucket; startMs: number } =>
      item !== null
  );
}

/** 还原远端 hour 趋势桶的 UTC 桶起点，供总览 / 对比 / 窄窗共用。
 * - 新版 epoch 秒/毫秒与带时区 ISO：严格解析后直接使用绝对时间戳；
 * - 旧版 `HH:00` 只有本地小时、缺日期：按 remote.from_ms/to_ms 计算服务端
 *   同款 UTC 整点序列，依有序 trend 与绝对时间锚点分段匹配（兼容跨午夜、
 *   年界、回拨重复和非整点时区）：无前锚点/仅后锚点时后向取最晚，仅前锚点
 *   时前向取最早，两锚点之间后向稳定匹配；每个点至多还原一次并保持严格
 *   递增；稀疏且缺少足够锚点时只是按顺序推断，不保证唯一；
 * - 无效/错粒度标签跳过；旧标签原始范围超过 400 天、片段超候选上限或缺少
 *   稳定窗口时跳过旧标签（混入的绝对时间标签仍保留）。
 * 不按 UI 子窗口预筛合法时间戳，窗口收口留给各自调用方。 */
export function resolveRemoteHourBuckets(
  remote: RemoteUsage
): Array<{ bucket: RemoteTrendBucket; startMs: number }> {
  const parsed: ParsedRemoteHour[] = [];
  for (const bucket of remote.trend) {
    const resolved = resolveRemoteLabel(bucket.label, "hour");
    if (!resolved) continue;
    parsed.push({ bucket, startMs: resolved.ms, label: resolved.label });
  }
  const fromMs = remote.from_ms;
  const toMs = remote.to_ms;
  const windowValid =
    Number.isFinite(fromMs) &&
    Number.isFinite(toMs) &&
    fromMs >= 0 &&
    toMs > fromMs;
  const alignedFrom = windowValid
    ? Math.floor(fromMs / HOUR_MS) * HOUR_MS
    : NaN;
  const legacyWindowValid =
    windowValid &&
    toMs - fromMs <= MAX_REMOTE_HOUR_WINDOW_MS &&
    Number.isFinite(alignedFrom) &&
    alignedFrom >= 0 &&
    !Number.isNaN(new Date(alignedFrom).getTime());
  const out: Array<{ bucket: RemoteTrendBucket; startMs: number }> = [];
  let prevAnchor: number | null = null;
  let index = 0;
  while (index < parsed.length) {
    const item = parsed[index];
    if (item.startMs !== null) {
      out.push({ bucket: item.bucket, startMs: item.startMs });
      prevAnchor = item.startMs;
      index++;
      continue;
    }
    const runStart = index;
    while (index < parsed.length && parsed[index].startMs === null) index++;
    const nextAnchor =
      index < parsed.length ? parsed[index].startMs : null;
    if (!legacyWindowValid) continue;
    out.push(
      ...resolveLegacyHourRun(
        parsed.slice(runStart, index),
        alignedFrom,
        toMs,
        prevAnchor,
        nextAnchor
      )
    );
  }
  return out;
}

interface ResolvedRemotePoint {
  point: TrendPoint;
  dayKey: string | null;
}

function remoteTrendEntries(
  remote: RemoteUsage,
  pricing: PricingConfig,
  fxRate: number,
  bucket: TrendBucket
): ResolvedRemotePoint[] {
  const entries: ResolvedRemotePoint[] = [];
  for (const b of remote.trend) {
    const resolved = resolveRemoteLabel(b.label, bucket);
    if (!resolved) continue;
    const cost_cny = b.by_model.reduce(
      (s, m) =>
        s +
        modelCost(
          m.model_id,
          m.input_tokens,
          m.output_tokens,
          m.cache_read_tokens,
          pricing,
          "cny",
          fxRate, m.source, m.cache_write_tokens ?? ((m.source === "claude" || m.source === "kimi") ? Math.max(0, m.total_tokens - m.input_tokens - m.output_tokens - m.cache_read_tokens) : 0)
        ),
      0
    );
    const cost_usd = b.by_model.reduce(
      (s, m) =>
        s +
        modelCost(
          m.model_id,
          m.input_tokens,
          m.output_tokens,
          m.cache_read_tokens,
          pricing,
          "usd",
          fxRate, m.source, m.cache_write_tokens ?? ((m.source === "claude" || m.source === "kimi") ? Math.max(0, m.total_tokens - m.input_tokens - m.output_tokens - m.cache_read_tokens) : 0)
        ),
      0
    );
    entries.push({
      dayKey: resolved.dayKey,
      point: {
        label: resolved.label,
        total_tokens: b.total_tokens,
        requests: b.requests,
        cost_cny,
        cost_usd,
        by_model: b.by_model.map((m): TrendPointModel => {
          const point: TrendPointModel = {
            model_id: m.model_id,
            provider_id: m.provider_id,
            requests: m.requests,
            input_tokens: m.input_tokens,
            output_tokens: m.output_tokens,
            cache_read_tokens: m.cache_read_tokens,
            total_tokens: m.total_tokens,
          };
          const cost = (m as { cost_usd?: number }).cost_usd;
          if (typeof cost === "number") point.cost_usd = cost;
          return point;
        }),
      },
    });
  }
  return entries;
}

/** 远端趋势桶 → 本地 TrendPoint 格式（远端无 cost，自算）。
 * 每个有效远端桶各自成点、保持原顺序与重复短标签，不覆盖同 label 桶；
 * 桶内 by_model 同步收敛为报告页模型维度柱状图所需字段。 */
export function remoteTrendToLocal(
  remote: RemoteUsage,
  pricing: PricingConfig,
  fxRate: number,
  bucket: TrendBucket
): TrendPoint[] {
  return remoteTrendEntries(remote, pricing, fxRate, bucket).map(
    (entry) => entry.point
  );
}

/** 合并两份趋势桶内的模型聚合（provider+model 二元键求和；任一方缺省按空处理）。 */
export function mergeByModel(
  a: TrendPoint["by_model"],
  b: TrendPoint["by_model"]
): TrendPoint["by_model"] | undefined {
  if ((!a || a.length === 0) && (!b || b.length === 0)) return undefined;
  const merged = new Map<string, TrendPointModel>();
  for (const m of [...(a ?? []), ...(b ?? [])]) {
    const key = modelIdentityKey(m.provider_id, m.model_id);
    const ex = merged.get(key);
    if (ex) {
      ex.requests += m.requests;
      ex.input_tokens = (ex.input_tokens ?? 0) + (m.input_tokens ?? 0);
      ex.output_tokens = (ex.output_tokens ?? 0) + (m.output_tokens ?? 0);
      ex.cache_read_tokens =
        (ex.cache_read_tokens ?? 0) + (m.cache_read_tokens ?? 0);
      ex.total_tokens += m.total_tokens;
      if (ex.cost_usd !== undefined || m.cost_usd !== undefined) {
        ex.cost_usd = (ex.cost_usd ?? 0) + (m.cost_usd ?? 0);
      }
    } else {
      merged.set(key, { ...m });
    }
  }
  return [...merged.values()].sort((x, y) => y.total_tokens - x.total_tokens);
}

/** 合并本地趋势 + 远端趋势。
 * 本地标签没有完整时间，按 label 分组后以出现次序一一配对；远端同自然日
 * 多出的同名桶（夏令时回拨重复小时）并入该日已配对的本地桶。远端独有桶
 * 保持原顺序追加，跨自然日/跨年的同名短标签不按 label 全局压成一条。 */
export function mergeTrend(
  local: TrendPoint[],
  remote: RemoteUsage,
  pricing: PricingConfig,
  fxRate: number,
  bucket: TrendBucket
): TrendPoint[] {
  const remoteEntries = remoteTrendEntries(remote, pricing, fxRate, bucket);
  const out: TrendPoint[] = local.map((l) => ({
    label: l.label,
    total_tokens: l.total_tokens,
    requests: l.requests,
    cost_cny: l.cost_cny,
    cost_usd: l.cost_usd,
    by_model: mergeByModel(l.by_model, undefined),
  }));
  const addRemote = (target: TrendPoint, source: TrendPoint) => {
    target.total_tokens += source.total_tokens;
    target.requests += source.requests;
    target.cost_cny += source.cost_cny;
    target.cost_usd += source.cost_usd;
    target.by_model = mergeByModel(target.by_model, source.by_model);
  };
  const localByLabel = new Map<string, number[]>();
  out.forEach((point, index) => {
    const indices = localByLabel.get(point.label);
    if (indices) indices.push(index);
    else localByLabel.set(point.label, [index]);
  });
  const remoteByLabel = new Map<string, number[]>();
  remoteEntries.forEach((entry, index) => {
    const indices = remoteByLabel.get(entry.point.label);
    if (indices) indices.push(index);
    else remoteByLabel.set(entry.point.label, [index]);
  });
  const usedRemote = new Array<boolean>(remoteEntries.length).fill(false);
  for (const [label, remoteIndices] of remoteByLabel) {
    const localIndices = localByLabel.get(label);
    if (!localIndices || localIndices.length === 0) continue;
    const pairCount = Math.min(localIndices.length, remoteIndices.length);
    // 同一 label 的已配对本地桶按远端本地自然日记住归属；只合并同一天
    // 多出的重复小时，跨日/跨年的额外桶保留为远端独有桶。
    const localByDay = new Map<string, number>();
    for (let i = 0; i < pairCount; i++) {
      const localIndex = localIndices[i];
      const remoteIndex = remoteIndices[i];
      const entry = remoteEntries[remoteIndex];
      addRemote(out[localIndex], entry.point);
      usedRemote[remoteIndex] = true;
      if (entry.dayKey !== null) localByDay.set(entry.dayKey, localIndex);
    }
    for (let i = pairCount; i < remoteIndices.length; i++) {
      const remoteIndex = remoteIndices[i];
      const entry = remoteEntries[remoteIndex];
      if (entry.dayKey === null) continue;
      const localIndex = localByDay.get(entry.dayKey);
      if (localIndex === undefined) continue;
      addRemote(out[localIndex], entry.point);
      usedRemote[remoteIndex] = true;
    }
  }
  remoteEntries.forEach((entry, index) => {
    if (!usedRemote[index]) out.push(entry.point);
  });
  return out;
}

/** 合并多来源趋势桶（SummaryTab 用）。
 * 每个来源内同一 label 按第 n 次出现对齐；来源按优先级依次补充并集。
 * 已确定的相对顺序不改写（首来源时序优先），后续来源的缺失桶按其在
 * 来源内的位置补充；空/稀疏来源只补缺。每个桶累计 Token、请求与双货币
 * 费用，重复短标签的多次出现保持独立。 */
export function mergeTrendSources(
  sources: ReadonlyArray<ReadonlyArray<TrendPoint> | null | undefined>
): TrendPoint[] {
  const order: TrendPoint[] = [];
  const positions = new Map<TrendPoint, number>();
  const slotsByLabel = new Map<string, Array<TrendPoint | undefined>>();
  const insertAt = (bucket: TrendPoint, index: number) => {
    order.splice(index, 0, bucket);
    for (let i = index; i < order.length; i++) positions.set(order[i], i);
  };
  for (const source of sources) {
    if (!source || source.length === 0) continue;
    const occurrences = new Map<string, number>();
    const sequence: Array<{ bucket: TrendPoint; isNew: boolean }> = [];
    for (const point of source) {
      const occurrence = occurrences.get(point.label) ?? 0;
      occurrences.set(point.label, occurrence + 1);
      let slots = slotsByLabel.get(point.label);
      if (!slots) {
        slots = [];
        slotsByLabel.set(point.label, slots);
      }
      let bucket = slots[occurrence];
      const isNew = bucket === undefined;
      if (!bucket) {
        bucket = {
          label: point.label,
          total_tokens: 0,
          requests: 0,
          cost_cny: 0,
          cost_usd: 0,
        };
        slots[occurrence] = bucket;
      }
      bucket.total_tokens += point.total_tokens;
      bucket.requests += point.requests;
      bucket.cost_cny += point.cost_cny;
      bucket.cost_usd += point.cost_usd;
      sequence.push({ bucket, isNew });
    }
    for (let i = 0; i < sequence.length; i++) {
      const { bucket, isNew } = sequence[i];
      if (!isNew) continue;
      const previous =
        i > 0 ? positions.get(sequence[i - 1].bucket) : undefined;
      if (previous !== undefined) {
        insertAt(bucket, previous + 1);
        continue;
      }
      let index = order.length;
      for (let j = i + 1; j < sequence.length; j++) {
        const following = positions.get(sequence[j].bucket);
        if (following !== undefined) {
          index = following;
          break;
        }
      }
      insertAt(bucket, index);
    }
  }
  return order;
}
