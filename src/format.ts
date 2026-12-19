import type { Currency } from "./types";

/** 展示币种：与面板一致，币种从属语言（中文=人民币、英文=美元） */
export function currencyOf(locale: string): Currency {
  return locale === "en" ? "usd" : "cny";
}

/** 格式化 token 数量：3.7M / 1280 / 1.2B */
export function formatTokens(n: number): string {
  if (n >= 1_000_000_000) return (n / 1_000_000_000).toFixed(2) + "B";
  if (n >= 1_000_000) return (n / 1_000_000).toFixed(2) + "M";
  if (n >= 1_000) return (n / 1_000).toFixed(1) + "K";
  return String(n);
}

/**
 * 跟随 UI 语言的 token 数量级格式化：中文用「万 / 亿」数量级
 * （161.7亿 / 219.3万，1 亿 = 1e8、1 万 = 1e4），英文沿用 K/M/B。
 * 负数不预期出现，按 0 以下原样返回（与 formatTokens 行为对齐）。
 */
export function formatTokensLocale(n: number, locale: "zh" | "en"): string {
  const { num, unit } = formatTokensParts(n, locale);
  return num + unit;
}

/** 数值与数量级单位拆分（KPI 数字大、单位小一档的分层排版用）：
 *  中文 万/亿，英文 B/M/K；无数量级时 unit 为空串。 */
export function formatTokensParts(
  n: number,
  locale: "zh" | "en"
): { num: string; unit: string } {
  if (locale === "zh") {
    if (n >= 1e8) return { num: trimZeros(n / 1e8), unit: "亿" };
    if (n >= 1e4) return { num: trimZeros(n / 1e4), unit: "万" };
    return { num: String(n), unit: "" };
  }
  if (n >= 1_000_000_000) return { num: trimZeros(n / 1e9), unit: "B" };
  if (n >= 1_000_000) return { num: trimZeros(n / 1e6), unit: "M" };
  if (n >= 1_000) return { num: trimZeros(n / 1e3), unit: "K" };
  return { num: String(n), unit: "" };
}

/** 数量级数值去掉无意义的小数尾零（1.50 → 1.5、2.00 → 2）。 */
function trimZeros(v: number): string {
  return v.toFixed(2).replace(/\.?0+$/, "");
}

/** 计数值（请求次数等）紧凑格式化：与 token 共用 万/亿、K/M/B 同一套台阶，
 *  窄窗 KPI 卡内放不下全量千分位数字。 */
export function formatCountLocale(n: number, locale: "zh" | "en"): string {
  return formatTokensLocale(n, locale);
}

/** 格式化金额 */
export function formatCost(n: number, currency: Currency): string {
  const symbol = currency === "cny" ? "¥" : "$";
  if (n === 0) return `${symbol}0.00`;
  if (n < 0.01) return `${symbol}${n.toFixed(4)}`;
  return `${symbol}${n.toFixed(2)}`;
}

/** Percentage points without the % sign. Reserve 0 and 100 for actual limits. */
export function quotaPercentText(pct: number): string {
  if (!Number.isFinite(pct) || pct < 0 || pct > 100) return "—";
  if (pct > 0 && pct < 0.1) return "<0.1";
  if (pct > 99.9 && pct < 100) return ">99.9";
  if (pct < 1 || pct > 99) return String(Math.round(pct * 10) / 10);
  return String(Math.round(pct));
}

/** 格式化百分比 */
export function formatPct(n: number): string {
  if (!isFinite(n)) return "—";
  return (n * 100).toFixed(1) + "%";
}

/** 毫秒差 → 倒计时核心（"2h 05m" 等纯数字部分）。
 *  原带的「后刷新」本地化后缀已拆出：由调用方经 t("common.refreshIn", { time }) 拼接。 */
export function formatCountdownCore(ms: number): string {
  const totalMin = Math.floor(ms / 60_000);
  if (totalMin < 1) return "<1m";
  const days = Math.floor(totalMin / (60 * 24));
  const hours = Math.floor((totalMin % (60 * 24)) / 60);
  const mins = totalMin % 60;
  return days > 0
    ? `${days}d ${hours}h`
    : hours > 0
      ? `${hours}h ${mins}m`
      : `${mins}m`;
}

/** 绝对时间戳 → 重置时间点短格式（"MM-DD HH:mm"，本地时区、24 小时制、不带年份）。
 *  withTime=false 只出日期（Cursor 日期精度专用：billing_cycle_end 只有日期，
 *  解析出的时分是假值，禁止展示）。无效时间戳返回空串。 */
export function formatResetStamp(
  ms: number,
  opts?: { withTime?: boolean }
): string {
  if (!Number.isFinite(ms)) return "";
  const d = new Date(ms);
  const p = (n: number) => String(n).padStart(2, "0");
  const date = `${p(d.getMonth() + 1)}-${p(d.getDate())}`;
  if (opts?.withTime === false) return date;
  return `${date} ${p(d.getHours())}:${p(d.getMinutes())}`;
}

// ============================================================
// Coding Plan 套餐等级 → 展示标签。
// 原先在 QuotaPanel / SummaryTab 各有一份 LEVEL_LABEL，多账号额度
// 展示（AccountsCard 等）也需要，统一收敛到这里共用。
// ============================================================

const LEVEL_LABEL: Record<string, string> = {
  lite: "Lite",
  pro: "Pro",
  max: "Max",
  ultra: "Ultra",
};

/** 套餐等级标签：已知等级（lite/pro/max/ultra）映射为首字母大写短标，
 *  未知等级原样返回（接口未来加档位时不至于显示空白） */
export function levelLabel(level: string): string {
  return LEVEL_LABEL[level] || level;
}

/** Codex Pro 档位的显示名称，与 Codex 客户端一致。 */
export function formatCodexPlan(plan: string | null | undefined): string | null {
  switch (plan?.trim().toLowerCase()) {
    case "prolite":
      return "Pro";
    case "pro":
      return "Pro (More)";
    case "promax":
      return "Pro (Max)";
    default:
      return plan ?? null;
  }
}

/** 解析本地日历日期 YYYY-MM-DD；格式或日历日期非法时返回 null。 */
function parseLocalDateParts(
  value: unknown
): { year: number; month: number; day: number } | null {
  if (typeof value !== "string") return null;
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value);
  if (!match) return null;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const date = localCalendarStart(year, month, day);
  if (
    date.getFullYear() !== year ||
    date.getMonth() !== month - 1 ||
    date.getDate() !== day
  ) {
    return null;
  }
  return { year, month, day };
}

/** 本地日历年月日 0 点；午夜不存在时由 Date 归一为当日首个有效时刻。 */
function localCalendarStart(year: number, month: number, day: number): Date {
  const date = new Date(0);
  date.setHours(0, 0, 0, 0);
  date.setFullYear(year, month - 1, day);
  return date;
}

/** 时间范围预设 → [from_ms, to_ms) 毫秒时间戳 */
export function rangeToMs(
  preset: string,
  custom?: { from: string; to: string }
): [number, number] {
  const now = Date.now();
  switch (preset) {
    case "today": {
      const d = new Date(now);
      d.setHours(0, 0, 0, 0);
      return [d.getTime(), now];
    }
    case "1d":
      return [now - 86400000, now];
    case "7d":
      return [now - 7 * 86400000, now];
    case "30d":
      return [now - 30 * 86400000, now];
    case "custom": {
      if (!custom) return [now - 86400000, now];
      const fromParts = parseLocalDateParts(custom.from);
      const toParts = parseLocalDateParts(custom.to);
      const from = fromParts
        ? localCalendarStart(fromParts.year, fromParts.month, fromParts.day).getTime()
        : NaN;
      // 结束日为半开上界：取下一本地日历日 0 点，完整包含所选结束日。
      // 直接从日历数字构造下一日，不能对所选日 0 点 setDate(+1)：若所选日
      // 午夜不存在（DST 跳到 01:00），会把下一日也带成 01:00。
      const to = toParts
        ? localCalendarStart(toParts.year, toParts.month, toParts.day + 1).getTime()
        : NaN;
      return [from, to];
    }
    default:
      return [now - 86400000, now];
  }
}

/** 格式化日期为 YYYY-MM-DD（本地时区）。
 *  不能用 toISOString（UTC）：东八区凌晨 0-8 点会得到"昨天"，
 *  导致 RangePicker 的日期上限错一天。 */
export function dateStr(ms: number): string {
  const d = new Date(ms);
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, "0");
  const day = String(d.getDate()).padStart(2, "0");
  return `${y}-${m}-${day}`;
}

/** 未保存自定义范围时的默认最近七天（含今天）：按同一 now 快照的本地
 *  日历日期回退 6 天，不能用固定 6*24h 毫秒（DST 会错一天）。 */
export function defaultCustomRange(
  nowMs = Date.now()
): { from: string; to: string } {
  const fromDate = new Date(nowMs);
  fromDate.setDate(fromDate.getDate() - 6);
  return { from: dateStr(fromDate.getTime()), to: dateStr(nowMs) };
}

/** 输出速度 tok/s：≥100 取整、否则一位小数（如 53.4 / 212） */
export function formatTps(v: number): string {
  return v >= 100 ? String(Math.round(v)) : v.toFixed(1);
}

/** 耗时格式化：<1s 毫秒、<1min 秒（一位小数）、否则分钟（一位小数） */
export function formatMs(v: number): string {
  if (v < 1000) return `${Math.round(v)}ms`;
  if (v < 60_000) return `${(v / 1000).toFixed(1)}s`;
  return `${(v / 60_000).toFixed(1)}min`;
}

/** 耗时统一秒单位格式化（速度面板指标格专用）：恒定秒量纲避免同一
 *  格内 ms 与 s 混排（881ms → 0.9s）；<100s 一位小数、更大取整秒
 *  防止数值过长挤爆窄格。与 formatMs（自适应量纲）并存，按场景选用 */
export function formatSeconds(v: number): string {
  if (v < 100_000) return `${(v / 1000).toFixed(1)}s`;
  return `${Math.round(v / 1000)}s`;
}
