/** 速度悬浮窗数值格式化（纯函数；中英文共用，单位保持 tok/s）。 */

export function clamp(v: number, lo: number, hi: number): number {
  return Math.min(hi, Math.max(lo, v));
}

/** tok/s：<100 保留 1 位小数，>=100 取整；0 显示 0.0？统一由调用方决定。 */
export function formatTps(v: number): string {
  if (!Number.isFinite(v) || v <= 0) return "0";
  if (v < 10) return v.toFixed(1);
  if (v < 100) return v.toFixed(1);
  return Math.round(v).toLocaleString("en-US");
}

export function formatTpsCompact(v: number): string {
  if (!Number.isFinite(v) || v <= 0) return "0";
  if (v < 10) return v.toFixed(1);
  if (v < 1000) return v.toFixed(0);
  if (v < 1_000_000) return (v / 1000).toFixed(1) + "k";
  return (v / 1_000_000).toFixed(2) + "M";
}

/** 秒数保留 2 位（首字延迟等）。 */
export function formatSeconds(ms: number | null | undefined): string {
  if (ms == null || !Number.isFinite(ms) || ms < 0) return "—";
  const s = ms / 1000;
  if (s < 10) return s.toFixed(2) + "s";
  if (s < 100) return s.toFixed(1) + "s";
  return Math.round(s) + "s";
}

export function formatMs(ms: number | null | undefined): string {
  if (ms == null || !Number.isFinite(ms) || ms < 0) return "—";
  if (ms < 1000) return Math.round(ms) + "ms";
  return formatSeconds(ms);
}

export function formatTokens(n: number | null | undefined): string {
  if (n == null || !Number.isFinite(n)) return "—";
  const abs = Math.abs(n);
  if (abs < 1000) return Math.round(n).toString();
  if (abs < 1_000_000) return (n / 1000).toFixed(abs >= 100_000 ? 0 : 1) + "K";
  if (abs < 1_000_000_000) return (n / 1_000_000).toFixed(abs >= 100_000_000 ? 0 : 2) + "M";
  return (n / 1_000_000_000).toFixed(2) + "B";
}

/** 金额：按货币符号/代码展示，小额保留 2~3 位有效小数。 */
export function formatMoney(amount: number | null | undefined, currency: string | null | undefined): string {
  if (amount == null || !Number.isFinite(amount)) return "—";
  const cur = (currency ?? "USD").toUpperCase();
  const symbol =
    cur === "USD" || cur === "$" ? "$" :
    cur === "CNY" || cur === "RMB" || cur === "¥" ? "¥" :
    cur === "EUR" || cur === "€" ? "€" :
    cur === "GBP" || cur === "£" ? "£" :
    cur === "JPY" ? "¥" : "";
  const abs = Math.abs(amount);
  const digits = abs >= 100 ? 2 : abs >= 1 ? 2 : abs >= 0.01 ? 3 : 4;
  const num = abs.toLocaleString("en-US", { minimumFractionDigits: digits, maximumFractionDigits: digits });
  if (symbol) return `${amount < 0 ? "-" : ""}${symbol}${num}`;
  return `${amount < 0 ? "-" : ""}${num} ${cur}`;
}

/** 重置倒计时：如 3h02m / 6d21h / 2m。 */
export function formatCountdown(resetAt: number | null | undefined, now: number): string {
  if (resetAt == null || !Number.isFinite(resetAt)) return "";
  const diff = resetAt - now;
  if (diff <= 0) return "0m";
  const mins = Math.floor(diff / 60000);
  if (mins < 60) return `${Math.max(1, mins)}m`;
  const hours = Math.floor(mins / 60);
  const remMin = mins % 60;
  if (hours < 24) return `${hours}h${String(remMin).padStart(2, "0")}m`;
  const days = Math.floor(hours / 24);
  const remH = hours % 24;
  return `${days}d${remH}h`;
}

/** 模型显示名：去掉渠道前缀（如 "openai/gpt-5" → "gpt-5"），过长时中段截断。 */
export function modelDisplayName(id: string): string {
  const t = (id ?? "").trim();
  if (!t) return "unknown";
  const slash = t.lastIndexOf("/");
  const base = slash >= 0 && slash < t.length - 1 ? t.slice(slash + 1) : t;
  return base.length > 30 ? base.slice(0, 27) + "…" : base;
}

export function providerLabel(provider: string): string {
  const t = (provider ?? "").trim();
  if (!t || t === "unknown") return "";
  const cleaned = t.replace(/^account:/, "");
  return cleaned.length > 18 ? cleaned.slice(0, 16) + "…" : cleaned;
}

export function formatClock(ts: number): string {
  try {
    return new Date(ts).toLocaleTimeString(undefined, { hour: "2-digit", minute: "2-digit" });
  } catch {
    return "";
  }
}
