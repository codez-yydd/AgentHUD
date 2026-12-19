import type { RequestLogRow, RequestLogsPage } from "../../types";

/** 导出单次上限（100 条/页 × 50 页）：防误点导出整天数据时长时间占用 IPC */
export const EXPORT_MAX_ROWS = 5_000;
/** 导出分页大小（后端单页上限就是 100） */
const EXPORT_PAGE_SIZE = 100;

/** 本地时间 "YYYY-MM-DD HH:mm:ss"（CSV 的可读时间列） */
export function stampText(ms: number): string {
  const d = new Date(ms);
  const p = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(
    d.getHours()
  )}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
}

/** CSV 字段转义：含分隔符 / 引号 / 换行时用双引号包裹并转义内部引号 */
function csvCell(value: string | number | null | undefined): string {
  const text = value == null ? "" : String(value);
  return /[",\r\n]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
}

/**
 * 按页生成 CSV。
 *
 * 表头固定英文（数据文件要比界面更稳定，Excel / Numbers / pandas 都认），
 * 时间给「本地可读串 + epoch 毫秒」两列：前者给人看，后者给二次处理对齐时区。
 * 带 UTF-8 BOM，避免 Excel 打开中文项目名 / 模型名乱码。
 */
function buildCsv(rows: RequestLogRow[], first: boolean): string {
  const header = [
    "time",
    "epoch_ms",
    "source",
    "device",
    "model",
    "project",
    "session_id",
    "input_tokens",
    "output_tokens",
    "cache_read_tokens",
    "cache_write_tokens",
    "reasoning_tokens",
    "total_tokens",
    "cost_usd",
    "cost_cny",
    "duration_ms",
    "ttft_ms",
    "speed_tps",
    "speed_quality",
    "timing_estimated",
    "status",
    "error_code",
    "retry_count",
    "service_tier",
  ];
  const lines = first ? [header.join(",")] : [];
  for (const row of rows) {
    lines.push(
      [
        stampText(row.started_at),
        row.started_at,
        row.source,
        row.device ?? "",
        row.model_id,
        row.project ?? "",
        row.session_id ?? "",
        row.input_tokens,
        row.output_tokens,
        row.cache_read_tokens,
        row.cache_write_tokens,
        row.reasoning_tokens,
        row.total_tokens,
        row.cost_usd,
        row.cost_cny,
        row.duration_ms ?? "",
        row.ttft_ms ?? "",
        row.speed_tps ?? "",
        row.speed_quality ?? "",
        row.timing_estimated ? "1" : "0",
        row.status ?? "",
        row.error_code ?? "",
        row.retry_count ?? 0,
        row.service_tier ?? "",
      ]
        .map(csvCell)
        .join(",")
    );
  }
  return (first ? "\ufeff" : "") + lines.join("\r\n") + "\r\n";
}

/** 只保留已编码的分页文本，换设备或筛选时丢弃整个导出。 */
export async function encodeLogExport(
  format: "csv" | "json",
  metadata: { from_ms: number; to_ms: number; filters: Record<string, string | null> },
  fetchPage: (page: number, size: number) => Promise<RequestLogsPage>,
  isCurrent: () => boolean
) {
  const chunks: string[] = [];
  let count = 0;
  let total = 0;
  for (let page = 0; count < EXPORT_MAX_ROWS; page++) {
    if (!isCurrent()) return null;
    const result = await fetchPage(page, EXPORT_PAGE_SIZE);
    if (!isCurrent()) return null;
    total = result.total;
    const rows = result.rows.slice(0, EXPORT_MAX_ROWS - count);
    if (format === "csv") {
      if (page === 0 || rows.length) chunks.push(buildCsv(rows, page === 0));
    } else if (rows.length) {
      if (count) chunks.push(",\n");
      chunks.push(rows.map(row => "    " + JSON.stringify(row, null, 2).replace(/\n/g, "\n    ")).join(",\n"));
    }
    count += rows.length;
    if (rows.length < EXPORT_PAGE_SIZE || count >= total) break;
  }
  const truncated = total > count && count === EXPORT_MAX_ROWS;
  if (format === "csv") return { content: chunks.join(""), truncated };

  const header = JSON.stringify({ exported_at: Date.now(), ...metadata, total }, null, 2);
  chunks.unshift(header.slice(0, -2) + ',\n  "rows": [' + (count ? "\n" : ""));
  chunks.push(count ? "\n  ]\n}" : "]\n}");
  return { content: chunks.join(""), truncated };
}
