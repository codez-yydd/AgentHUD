/**
 * 请求日志页（主窗口第四页）：本地来源的请求级明细，按时间倒序分页；
 * 数据范围「全部设备」时后端再并入同步服务端上其他设备的明细（远端行带
 * device 字段，耗时 / 首字 / 速度恒为「—」）。
 *
 * 结构：页头（时间范围触发按钮 + 刷新 + 自动刷新档位窄下拉成组 + 导出）→ 汇总
 * 指标行（总请求数 / Token 总量 / 输入 / 输出 / 总成本 / 缓存命中率，当前
 * 筛选条件下的**全范围**聚合）→ 明细表卡（卡头右侧挂设备 / 来源 / 模型筛选
 * 组；表体 10 列）→ 分页条 → 详情抽屉。
 *
 * 版面：本页是唯一「不整页滚动」的页（.db-logs-page：flex 列 + 内部滚动），
 * 表格卡 flex:1、表体 .db-table-wrap 纵向滚动 + sticky 表头，分页条固定卡底
 * ——长列表不会把分页条推出屏幕（900×640 最小窗口同样可用）。
 *
 * 数据事实：Cursor 没有本地逐条库（只有远端接口的日粒度汇总），本页不含它
 * （「全部设备」口径下远端 cursor 明细同样不进表格，与本地口径一致）；页头
 * 「设备」下拉支持全部设备 / 本机 / 各远端设备（选具体设备时后端只查该设备、
 * 跳过本机来源，远端行带设备名徽标，见 LogTable），偏好独立存 localStorage
 * 键 zbar-logs-device——**不读写总览页的 zbar-dashboard-scope**，两页口径
 * 互不影响；未启用多设备同步时下拉禁用、固定本机口径；未安装 / 未用过的来源
 * 由后端按 0 条返回，页面静默显示空态，不报错。
 *
 * 交互约定：
 *  - 筛选（设备 / 来源 / 模型 / 范围）变化即回到第 1 页——否则会停在
 *    「第 3 页但只有 1 页数据」的空结果上；
 *  - 首发射数与同步配置读取并行：配置读毕（成功或失败）才发首个请求，避免
 *    「先按本机查、配置到达后又按全部设备全量重取」的双取（与总览页同款
 *    规避，等待期骨架本就在展示）；
 *  - 时间范围收进页头单个触发按钮（预设档在弹出面板顶部快捷行，点一下即生效
 *    并收起；见 CustomRangeMenu）：自定义与预设互斥，选预设即清自定义；
 *    自定义区间（起止自然日）直接作为后端查询窗口，不按「此刻」推算；
 *    本页不限制最早日期（后端存有全部历史记录）；
 *  - 模型筛选**不自动清空**：换来源 / 范围后该模型可能没有请求，此时空态给出
 *    说明与「清除模型筛选」按钮，选中值保留在控件里由用户决定；
 *  - 页码文案与分页按钮基于「已生效页码」（rowsPage，即当前表格里那批数据所属
 *    的页），翻页等待期不会出现「第 3 页」配第 2 页数据的错位；
 *  - 「刷新」按钮重取明细 + 清单（不做模块级缓存，见 useLogsData）；
 *  - 页头「自动刷新」下拉选间隔（关闭 / 实时 / 5 / 10 / 30 / 60 秒，默认
 *    30 秒，localStorage 键 zbar-logs-refresh-ms 持久化）：间隔 > 0 时定时走
 *    useLogsData 的**静默**刷新（不置 loading——刷新按钮不转圈、表格与指标
 *    不压暗、不闪骨架），保持当前筛选与页码；「实时」档静默刷新只重取明细
 *    （清单不陪跑），静默轮在上一笔明细还在途中时跳过（不叠加请求，见
 *    useLogsData）；document.hidden 时跳过本次，
 *    避免后台空转查询——macOS WKWebView 里窗口被其它窗口完全遮住 / 窗口
 *    被 hide 同样置 hidden，隐藏期间整页不刷新，恢复可见时补刷一次（见
 *    下方 visibilitychange effect），否则切回窗口看到的旧表最长要再等一个
 *    刷新间隔才有新数据；自动刷新关闭时不补刷（尊重手动模式）；
 *  - 远端不可达 / 未启用同步 / 旧服务端 404（scope=all 时）：后端自动降级为
 *    纯本机口径（failed_sources 里给 "remote"），有数据才用一行 .db-hintbar
 *    弱提示，不清空表格、不打断。
 */
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useI18n, type MessageKey } from "../../i18n";
import { EmptyState } from "../../layout";
import { DropdownMenu, type DropdownOption } from "../../DropdownMenu";
import { listRemoteDevices, selectableRemoteDevices } from "../../api";
import type { SyncConfig } from "../../types";
import {
  formatCost,
  formatCountLocale,
  formatPct,
  formatTokensLocale,
} from "../../format";
import { RefreshIcon } from "../icons";
import { RefreshedAgo } from "../RefreshedAgo";
import { Card, PageTitleWithDesc, Skeleton } from "../primitives";
import {
  CustomRangeMenu,
  formatRangeSummary,
  type CustomRangeValue,
} from "../CustomRangeMenu";
import { costOf } from "../overview/derive";
import { useCurrencyPref } from "../settings/currencyPref";
import {
  getSyncConfigClearGeneration,
  isSyncConfigReadInFlight,
  peekSyncConfigCached,
  readSyncConfigCached,
  subscribeSyncConfigCache,
} from "../syncConfig";
import type {
  Currency,
  DeviceInfo,
  RequestLogRow,
  RequestLogScope,
  RequestLogSource,
  RequestLogSummary,
} from "../../types";
import { getRequestLogs, saveReport } from "../../api";
import { LogTable, LogTableSkeleton } from "./LogTable";
import { RequestDetailDrawer } from "./RequestDetailDrawer";
import { useLogsData } from "./useLogsData";
import {
  LOGS_DEVICE_LIST_TIMEOUT_MS,
  cachedLogsDeviceList,
  logsDeviceListIdentity,
  resolveLogsDeviceScope,
  storeLogsDeviceList,
  type LogsDeviceListStatus,
} from "./deviceList";
import {
  LOG_PAGE_SIZE,
  LOG_SOURCES,
  LOGS_RANGES,
  REFRESH_MS_DEFAULT,
  REFRESH_MS_OPTIONS,
  REFRESH_MS_REALTIME,
  exactCount,
  rangeWindow,
  refreshIntervalLabel,
  sourceLabel,
  type LogsRange,
} from "./model";

/** 刷新时刻（本地时区 HH:mm:ss；与总览页页头同款） */
function timeText(ms: number): string {
  const d = new Date(ms);
  const p = (n: number) => String(n).padStart(2, "0");
  return `${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
}

/** 导出单次上限（100 条/页 × 50 页）：防误点导出整天数据时长时间占用 IPC */
const EXPORT_MAX_ROWS = 5_000;
/** 导出分页大小（后端单页上限就是 100） */
const EXPORT_PAGE_SIZE = 100;

/** 本地时间 "YYYY-MM-DD HH:mm:ss"（CSV 的可读时间列） */
function stampText(ms: number): string {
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
 * 导出 CSV 全文。
 *
 * 表头固定英文（数据文件要比界面更稳定，Excel / Numbers / pandas 都认），
 * 时间给「本地可读串 + epoch 毫秒」两列：前者给人看，后者给二次处理对齐时区。
 * 带 UTF-8 BOM，避免 Excel 打开中文项目名 / 模型名乱码。
 */
function buildCsv(rows: RequestLogRow[]): string {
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
  const lines = [header.join(",")];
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
  return `\ufeff${lines.join("\r\n")}\r\n`;
}

/**
 * 设备筛选偏好持久化键（zbar-logs-device）：与总览页的数据范围键
 * （zbar-dashboard-scope）**独立**——本页选设备不影响总览页口径，反之亦然。
 * 取值：all（全部设备，缺省）/ local（仅本机）/ 具体远端设备 id。
 */
const DEVICE_KEY = "zbar-logs-device";

/** 读取设备偏好：无值 / 空串回退 all（存量兼容：首次无键即全部设备）；
 *  具体设备 id 原样保留——是否仍存在于服务端由清单到位后的兜底 effect 校正 */
function loadLogsDevice(): string {
  try {
    const saved = localStorage.getItem(DEVICE_KEY);
    if (saved) return saved;
  } catch {
    /* 存储不可用：回退默认设备口径 */
  }
  return "all";
}

/** 写入设备偏好（失败静默：记忆仅锦上添花，不影响取数） */
function saveLogsDevice(value: string): void {
  try {
    localStorage.setItem(DEVICE_KEY, value);
  } catch {
    /* 忽略：QuotaExceededError、隐私模式等 */
  }
}

/** 恢复可见补刷的最小间隔（毫秒）：距上次成功取数不足该值时不补刷——
 *  刚刷过的数据没必要因一次窗口切换再取一轮 */
const VISIBLE_RELOAD_GAP_MS = 5_000;

/** 间隔偏好持久化键（与热力图模式 zbar-heat-mode 同款：只记用户选择，不参与
 *  取数语义；重启后停留在上次选的档位，不被重置回默认） */
const REFRESH_MS_KEY = "zbar-logs-refresh-ms";

/** 读取间隔偏好：缺省 / 空串 / 非法值一律回退 30 秒（注意 "0" 是合法档位） */
function loadRefreshMs(): number {
  try {
    const saved = localStorage.getItem(REFRESH_MS_KEY);
    if (saved) {
      const ms = Number(saved);
      if (REFRESH_MS_OPTIONS.includes(ms)) return ms;
    }
  } catch {
    /* 存储不可用：回退默认间隔 */
  }
  return REFRESH_MS_DEFAULT;
}

/** 写入间隔偏好（失败静默：记忆仅锦上添花，不影响刷新行为） */
function saveRefreshMs(ms: number): void {
  try {
    localStorage.setItem(REFRESH_MS_KEY, String(ms));
  } catch {
    /* 忽略：QuotaExceededError、隐私模式等 */
  }
}

/**
 * 汇总指标行：总请求数 / Token 总量 / 输入 / 输出 / 总成本 / 缓存命中率
 * （当前筛选条件下的全范围聚合，后端一次返回，翻页不变）。
 *
 * 状态降级：
 *  - 首载（无旧值）→ 六个骨架块（形状与真实值同宽，不跳版）；
 *  - 刷新 / 翻页（有旧值）→ 数值压暗（db-logs-metrics--busy），不闪空；
 *  - 错误 / 无数据（summary 为 null）→ 全部显示灰化「—」；
 *  - token 三格：有请求即有值，0 是有效值（与请求数格一致直接显示 0）；
 *  - 命中率 null（分母为 0）→ 「—」；总成本无任何价格数据（折算为 0）→ 「—」
 *    并给 title 说明（与表格「未定价」同一套口径）。
 *
 * token 口径：总量 = total_tokens（输入 + 输出 + 缓存等全部口径的总量）；
 * 输入的跨源口径差异（zcode / codex / dsh / opencode / minimaxcode 的
 * input 已含缓存读，claude / kimi 不含缓存读写）写进 title 提示，详见
 * src-tauri/src/request_logs.rs 文件头「汇总指标」注释。数值格用
 * formatTokensLocale（与表格逐行同一格式化函数）；title = 精确值
 * （exactCount）· 口径说明（与表格缓存列 cacheCellTitle「精确值在 title」
 * 同一先例），无值（「—」态）只留口径说明。
 */
function LogsMetrics({
  summary,
  loading,
  currency,
}: {
  summary: RequestLogSummary | null;
  loading: boolean;
  currency: Currency;
}) {
  const { locale, t } = useI18n();
  const placeholder = loading && summary == null;
  const busy = loading && summary != null;
  const cost = summary ? costOf(summary.cost_usd, summary.cost_cny, currency) : 0;
  const costText = summary != null && cost > 0 ? formatCost(cost, currency) : null;
  const hitRate = summary?.cache_hit_rate ?? null;
  // token 三格 title：有值 = 精确值（exactCount）· 口径说明；「—」态退回
  // 纯口径说明（hint 词条本身不含数值，与表格缓存列「精确值在 title」同一先例）
  const tokenTitle = (hintKey: MessageKey, n: number | null | undefined): string =>
    n == null ? t(hintKey) : `${exactCount(n, locale)} · ${t(hintKey)}`;
  // value = null → 灰化「—」；title 只在该格确实没有值（或有口径说明）时给
  const cells: { key: string; label: string; value: string | null; title?: string; detail?: string }[] = [
    {
      key: "requests",
      label: t("dashboard.logs.metricsRequests"),
      value: summary ? exactCount(summary.requests, locale) : null,
    },
    {
      key: "tokensTotal",
      label: t("dashboard.logs.metricsTokensTotal"),
      value:
        summary != null ? formatTokensLocale(summary.total_tokens, locale) : null,
      title: tokenTitle(
        "dashboard.logs.metricsTokensTotalHint",
        summary?.total_tokens
      ),
    },
    {
      key: "inputTokens",
      label: t("dashboard.logs.metricsInputTokens"),
      value:
        summary != null ? formatTokensLocale(summary.input_tokens, locale) : null,
      title: tokenTitle(
        "dashboard.logs.metricsInputTokensHint",
        summary?.input_tokens
      ),
    },
    {
      key: "outputTokens",
      label: t("dashboard.logs.metricsOutputTokens"),
      value:
        summary != null ? formatTokensLocale(summary.output_tokens, locale) : null,
      title: tokenTitle(
        "dashboard.logs.metricsOutputTokensHint",
        summary?.output_tokens
      ) + ` · ${t("dashboard.logs.metricsOutputShareHint")}`,
      detail: summary && summary.total_tokens > 0
        ? formatPct(summary.output_tokens / summary.total_tokens) : "—",
    },
    {
      key: "cost",
      label: t("dashboard.logs.metricsCost"),
      value: costText,
      // 展示「—」时才解释（有值时 hover 提示「没有可计价数据」会误导）
      title: costText == null ? t("dashboard.logs.metricsCostHint") : undefined,
    },
    {
      key: "cache",
      label: t("dashboard.logs.metricsCacheHit"),
      value: hitRate != null ? formatPct(hitRate) : null,
      title: t("dashboard.logs.metricsCacheHint"),
    },
  ];
  return (
    <div
      className={`db-logs-metrics db-logs-metrics--single-row${busy ? " db-logs-metrics--busy" : ""}`}
      aria-busy={busy || undefined}
    >
      {cells.map((cell) => (
        <div className="db-logs-metric" key={cell.key} title={cell.title}>
          <span className="db-logs-metric__label">{cell.label}</span>
          {placeholder ? (
            <Skeleton className="db-logs-metric__skeleton" />
          ) : (
            <span
              className={`db-logs-metric__value num${
                cell.value == null ? " db-logs-metric__value--dash" : ""
              }`}
            >
              {cell.value ?? "—"}
            </span>
          )}
          {!placeholder && cell.detail != null && (
            <span className="db-logs-metric__detail" aria-label={`${t("dashboard.logs.metricsOutputShare")}: ${cell.detail}`}>
              ({cell.detail})
            </span>
          )}
        </div>
      ))}
    </div>
  );
}

interface SharedSyncState {
  config: SyncConfig | null;
  ready: boolean;
  epoch: number;
}

/**
 * 日志页外壳：订阅共享同步配置的 clear / 更新，按身份/失效代数重挂载内容页。
 * 清空时先收起旧身份内容（行、详情、标签、在途导出一并失效），配置真正
 * 更新后重建；不轮询、不为订阅额外发起 IPC。同身份刷新不重挂载，避免
 * 其它页面的正常读取造成重复查询或循环。
 */
export function LogsPage() {
  const [shared, setShared] = useState<SharedSyncState>(() => {
    const cfg = peekSyncConfigCached();
    return {
      config: cfg,
      ready: cfg != null,
      epoch: getSyncConfigClearGeneration(),
    };
  });
  const pendingEpochRef = useRef<number | null>(null);

  useEffect(() => {
    const unsubscribe = subscribeSyncConfigCache((event) => {
      setShared((prev) => {
        if (event.clearGeneration < prev.epoch) return prev;
        if (event.status === "ready" && event.config != null) {
          if (
            prev.ready &&
            prev.config === event.config &&
            prev.epoch === event.clearGeneration
          ) {
            return prev;
          }
          return {
            config: event.config,
            ready: true,
            epoch: event.clearGeneration,
          };
        }
        if (event.status === "pending") {
          return {
            config: null,
            ready: false,
            epoch: event.clearGeneration,
          };
        }
        // failed：无有效缓存时按未启用同步降级本机；已有有效缓存的失败
        // 不会走到该事件，保持当前有效配置。
        if (prev.ready) return prev;
        return {
          config: null,
          ready: true,
          epoch: event.clearGeneration,
        };
      });
    });
    // 补查订阅安装期间的共享缓存变化，避免错过挂载/订阅之间的 clear 或更新。
    const currentConfig = peekSyncConfigCached();
    const currentEpoch = getSyncConfigClearGeneration();
    setShared((prev) => {
      if (currentConfig != null) {
        if (
          prev.ready &&
          prev.config === currentConfig &&
          prev.epoch === currentEpoch
        ) {
          return prev;
        }
        return { config: currentConfig, ready: true, epoch: currentEpoch };
      }
      if (currentEpoch !== prev.epoch) {
        return { config: null, ready: false, epoch: currentEpoch };
      }
      return prev;
    });
    return unsubscribe;
  }, []);

  pendingEpochRef.current = shared.ready ? null : shared.epoch;
  // clear 后若没有别的调用方立即接手读取，则自动发起一轮恢复读取
  // （仅当仍处于同一 pending 代数且无在途读取时执行一次，不轮询、不重复 IPC）。
  useEffect(() => {
    if (shared.ready) return;
    let cancelled = false;
    void Promise.resolve().then(() => {
      if (cancelled) return;
      if (pendingEpochRef.current !== shared.epoch) return;
      if (peekSyncConfigCached() != null) return;
      if (isSyncConfigReadInFlight()) return;
      void readSyncConfigCached();
    });
    return () => {
      cancelled = true;
    };
  }, [shared.ready, shared.epoch]);

  const identity = shared.ready ? logsDeviceListIdentity(shared.config) : null;
  const contentKey = shared.ready
    ? `${shared.epoch}:${identity ?? "local"}`
    : `${shared.epoch}:pending`;
  const retrySyncConfig = () => {
    if (isSyncConfigReadInFlight() || peekSyncConfigCached() != null) return;
    void readSyncConfigCached();
  };
  return (
    <LogsPageContent
      key={contentKey}
      syncConfig={shared.config}
      syncReady={shared.ready}
      onRetryConfig={retrySyncConfig}
    />
  );
}

function LogsPageContent({
  syncConfig,
  syncReady,
  onRetryConfig,
}: {
  syncConfig: SyncConfig | null;
  syncReady: boolean;
  onRetryConfig: () => void;
}) {
  const { locale, t } = useI18n();
  const [range, setRange] = useState<LogsRange>("today");
  /** 自定义区间（非空 = 自定义模式，与四档预设互斥：预设档选中时清空） */
  const [customRange, setCustomRange] = useState<CustomRangeValue | null>(null);
  /** 后端来源名；空串 = 全部来源 */
  const [source, setSource] = useState("");
  /** 模型 id；空串 = 不筛（换来源 / 范围不自动清空，失效时由空态提示处理） */
  const [model, setModel] = useState("");
  /** 设备筛选（all = 全部设备合并 / local = 仅本机 / 具体 id = 只查该远端
   *  设备）：独立偏好（zbar-logs-device），懒初始化只读一次、变更即时写入 */
  const [device, setDevice] = useState<string>(() => loadLogsDevice());
  /** 身份隔离的远端设备清单状态（当前身份 + 成功/加载/失败） */
  const [deviceListState, setDeviceListState] = useState<{
    identity: string;
    list: DeviceInfo[];
    status: "ready" | "loading" | "failed";
  } | null>(() => {
    const identity = logsDeviceListIdentity(syncConfig);
    const list = identity ? cachedLogsDeviceList(identity) : null;
    return identity && list
      ? { identity, list, status: "ready" }
      : null;
  });
  const [deviceListRetry, setDeviceListRetry] = useState(0);
  /** 请求页码（1 基，页面语义） */
  const [page, setPage] = useState(1);
  /** 详情抽屉当前行（null = 关闭） */
  const [active, setActive] = useState<RequestLogRow | null>(null);
  /** 自动刷新间隔（毫秒，0 = 关闭）；偏好懒初始化，只在挂载时读一次 */
  const [refreshMs, setRefreshMs] = useState<number>(() => loadRefreshMs());
  /** 正在导出的格式（null = 空闲）：导出期间禁用下拉，避免并发翻页抢 IPC */
  const [exporting, setExporting] = useState<"csv" | "json" | null>(null);
  /** 导出结果提示（写盘路径 / 失败原因 / 截断说明；null = 不显示） */
  const [exportStatus, setExportStatus] = useState<string | null>(null);
  const deviceListReqRef = useRef(0);
  const mountedRef = useRef(true);
  const exportRunRef = useRef(0);
  const exportOwnerRef = useRef(0);
  const exportContextKeyRef = useRef("");

  const syncEnabled = !!syncConfig?.enabled && !!syncConfig.device_token;
  const deviceListIdentity = logsDeviceListIdentity(syncConfig);
  const deviceListIdentityRef = useRef(deviceListIdentity);
  deviceListIdentityRef.current = deviceListIdentity;
  const currentDeviceListState =
    syncEnabled && deviceListState?.identity === deviceListIdentity
      ? deviceListState
      : null;
  const deviceListStatus: LogsDeviceListStatus = syncEnabled
    ? (currentDeviceListState?.status ?? "idle")
    : "idle";
  const devices = currentDeviceListState?.list ?? [];
  const deviceScope = resolveLogsDeviceScope(
    syncConfig,
    device,
    deviceListStatus,
    devices
  );
  const effectiveDevice = deviceScope.effectiveDevice;
  /** 具体远端设备筛选（仅当前身份列表验证通过后非空） */
  const selectedDevice = deviceScope.selectedDevice;
  const scope: RequestLogScope = deviceScope.scope;
  /** 具体设备偏好等待列表验证期间挂起所有取数，不先用旧口径查一次 */
  const dataReady = syncReady && !deviceScope.waitingForDeviceList;
  const exportContextKey = JSON.stringify([
    deviceListIdentity,
    effectiveDevice,
    selectedDevice,
    scope,
    range,
    customRange?.fromMs ?? null,
    customRange?.toMs ?? null,
    source,
    model,
    dataReady,
  ]);
  exportContextKeyRef.current = exportContextKey;

  // 远端设备清单：按同步身份隔离缓存，60 秒新鲜期内命中复用；失败/超时
  // 安全降级为无清单（具体设备偏好回本机），手动刷新可重试。
  useEffect(() => {
    if (!deviceListIdentity) return;
    const cached = cachedLogsDeviceList(deviceListIdentity);
    if (cached) {
      setDeviceListState((previous) =>
        previous &&
        previous.identity === deviceListIdentity &&
        previous.status === "ready" &&
        previous.list === cached
          ? previous
          : { identity: deviceListIdentity, list: cached, status: "ready" }
      );
      return;
    }
    const reqId = ++deviceListReqRef.current;
    let cancelled = false;
    setDeviceListState({
      identity: deviceListIdentity,
      list: [],
      status: "loading",
    });
    const timer = window.setTimeout(() => {
      if (
        cancelled ||
        reqId !== deviceListReqRef.current ||
        deviceListIdentityRef.current !== deviceListIdentity
      ) {
        return;
      }
      deviceListReqRef.current++;
      setDeviceListState({
        identity: deviceListIdentity,
        list: [],
        status: "failed",
      });
    }, LOGS_DEVICE_LIST_TIMEOUT_MS);
    listRemoteDevices()
      .then((list) => {
        if (
          cancelled ||
          reqId !== deviceListReqRef.current ||
          deviceListIdentityRef.current !== deviceListIdentity
        ) {
          return;
        }
        window.clearTimeout(timer);
        storeLogsDeviceList(deviceListIdentity, list);
        setDeviceListState({ identity: deviceListIdentity, list, status: "ready" });
      })
      .catch(() => {
        if (
          cancelled ||
          reqId !== deviceListReqRef.current ||
          deviceListIdentityRef.current !== deviceListIdentity
        ) {
          return;
        }
        window.clearTimeout(timer);
        setDeviceListState({
          identity: deviceListIdentity,
          list: [],
          status: "failed",
        });
      });
    return () => {
      cancelled = true;
      window.clearTimeout(timer);
      deviceListReqRef.current++;
    };
  }, [deviceListIdentity, deviceListRetry]);

  // 存量偏好里的设备 id 已不在服务端（设备被删除 / 服务器重置）：回退
  // 「全部设备」，仅当前身份清单成功确认不存在时触发；失败/超时保留偏好。
  useEffect(() => {
    if (!deviceScope.fallbackToAll || device === "all") return;
    setDevice("all");
    saveLogsDevice("all");
  }, [deviceScope.fallbackToAll, device]);

  const {
    rows,
    rowsViewKey,
    rowsPage,
    total,
    summary,
    failedSources,
    loading,
    error,
    lastUpdatedAt,
    models,
    reload,
  } = useLogsData({
    range,
    custom: customRange,
    source,
    model,
    scope,
    device: selectedDevice ?? "",
    ready: dataReady,
    page,
  });

  // 币种：读设置（默认跟随语言 = 升级前 currencyOf(locale) 同一口径；
  // 设置页手动指定后全页跟随）
  const { currency } = useCurrencyPref();
  const pages = Math.max(1, Math.ceil(total / LOG_PAGE_SIZE));
  // 表内仍是旧行时的取数中状态：压暗 + 不可点开详情（见 LogTable 的 busy）
  const busy = loading && rows.length > 0;
  // 时间列「今天」判定与「上次刷新」共用的基准时刻：取最近一次成功取数时刻
  // （取数后必然重渲染，跨日时也会随下一次刷新自动修正）
  const nowMs = lastUpdatedAt ?? Date.now();

  // 筛选变化一律回第 1 页（见文件头交互约定）；模型选中值保留。
  // 预设档与自定义互斥：选预设清自定义，应用自定义则自定义生效（预设值保留
  // 在 state 里，仅作为「取消自定义」后的回退档）
  function changeRange(next: LogsRange) {
    setRange(next);
    setCustomRange(null);
    setPage(1);
  }
  function changeCustom(next: CustomRangeValue) {
    setCustomRange(next);
    setPage(1);
  }
  function changeSource(next: string) {
    setSource(next);
    setPage(1);
  }
  function changeModel(next: string) {
    setModel(next);
    setPage(1);
  }
  /** 切换设备筛选：独立偏好（即时持久化），并回第 1 页 */
  function changeDevice(next: string) {
    if (next !== "all" && next !== "local") {
      if (
        !syncEnabled ||
        !selectableRemoteDevices(devices, syncConfig?.device_id).some(
          (item) => item.device_id === next
        )
      ) {
        return;
      }
    }
    setDevice(next);
    saveLogsDevice(next);
    setPage(1);
  }
  /** 手动刷新：设备清单失败/超时后顺带重试清单；正常 all/local 不受影响 */
  function handleManualRefresh() {
    if (syncReady && syncConfig == null) onRetryConfig();
    if (
      syncEnabled &&
      deviceListStatus !== "ready" &&
      deviceListStatus !== "loading"
    ) {
      if (deviceListIdentity) {
        setDeviceListState({
          identity: deviceListIdentity,
          list: [],
          status: "loading",
        });
      }
      setDeviceListRetry((n) => n + 1);
    }
    reload();
  }
  function clearModel() {
    setModel("");
    setPage(1);
  }

  /** 切换自动刷新间隔：立即生效（定时器由下方 effect 按新间隔重建）并持久化 */
  function changeRefreshMs(next: number) {
    if (!REFRESH_MS_OPTIONS.includes(next)) return;
    setRefreshMs(next);
    saveRefreshMs(next);
  }

  /**
   * 导出当前筛选条件下的全量明细（CSV / JSON）。
   *
   * 页面表格只持有当前页（最多 100 行），所以这里按 100 条一页往后翻，直到
   * 取满上限或没有更多；口径（来源 / 模型 / 设备 / 时间范围 / scope）与表格
   * 完全一致，导出的就是"眼前这份筛选"的全量。
   * 写盘复用 save_report：落到 ~/.agenthud/reports/ 并打开所在目录。
   */
  async function handleExport(format: "csv" | "json") {
    if (exporting || !dataReady) return;
    const runId = ++exportRunRef.current;
    const exportIdentity = deviceListIdentity;
    const exportKey = exportContextKey;
    const exportClearGeneration = getSyncConfigClearGeneration();
    exportOwnerRef.current = runId;
    setExporting(format);
    setExportStatus(null);
    const isCurrentExport = () =>
      mountedRef.current &&
      exportRunRef.current === runId &&
      exportContextKeyRef.current === exportKey &&
      deviceListIdentityRef.current === exportIdentity &&
      getSyncConfigClearGeneration() === exportClearGeneration &&
      logsDeviceListIdentity(peekSyncConfigCached()) === exportIdentity;
    try {
      const { fromMs, toMs } = customRange ?? rangeWindow(range, Date.now());
      const collected: RequestLogRow[] = [];
      let totalRows = 0;
      for (
        let index = 0;
        collected.length < EXPORT_MAX_ROWS;
        index += 1
      ) {
        if (!isCurrentExport()) return;
        const result = await getRequestLogs(
          fromMs,
          toMs,
          index,
          EXPORT_PAGE_SIZE,
          {
            agent: source ? (source as RequestLogSource) : undefined,
            model: model || undefined,
            scope,
            device: selectedDevice ?? "",
          }
        );
        if (!isCurrentExport()) return;
        totalRows = result.total;
        collected.push(...result.rows);
        if (result.rows.length < EXPORT_PAGE_SIZE) break;
      }
      const rowsToWrite = collected.slice(0, EXPORT_MAX_ROWS);
      // 只有"确实还有没导出的行"才提示截断（刚好整页取满不算）
      const truncated =
        collected.length >= EXPORT_MAX_ROWS && totalRows > rowsToWrite.length;
      const stamp = stampText(Date.now()).replace(/[: ]/g, "-");
      const content =
        format === "csv"
          ? buildCsv(rowsToWrite)
          : JSON.stringify(
              {
                exported_at: Date.now(),
                from_ms: fromMs,
                to_ms: toMs,
                filters: {
                  source: source || null,
                  model: model || null,
                  scope,
                  device: selectedDevice ?? null,
                },
                total: totalRows,
                rows: rowsToWrite,
              },
              null,
              2
            );
      if (!isCurrentExport()) return;
      const path = await saveReport(content, `请求日志-${stamp}.${format}`);
      if (!isCurrentExport()) return;
      const base = t("dashboard.logs.exported", { path });
      setExportStatus(
        truncated
          ? `${base} ${t("dashboard.logs.exportTruncated", {
              n: EXPORT_MAX_ROWS,
            })}`
          : base
      );
    } catch (e) {
      if (!isCurrentExport()) return;
      setExportStatus(t("dashboard.logs.exportFailed", { msg: String(e) }));
    } finally {
      if (mountedRef.current && exportOwnerRef.current === runId) {
        exportOwnerRef.current = 0;
        setExporting(null);
      }
    }
  }

  // 卸载即作废在途导出；筛选/设备/身份/就绪态变化同样中止旧分页循环，
  // 不让旧设备继续翻页或把旧口径结果写盘。
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      exportRunRef.current++;
      exportOwnerRef.current = 0;
    };
  }, []);
  useEffect(() => {
    exportRunRef.current++;
    exportOwnerRef.current = 0;
    setExporting(null);
  }, [exportContextKey]);

  // 页码越界回收：数据变少（刷新 / 清筛选后总条数下降）时把页码收进范围。
  // 判定基于「已生效页码」与已到手的 total，避免用待请求的页码做递归。
  useEffect(() => {
    if (!loading && total > 0 && rowsPage > pages) setPage(pages);
  }, [loading, total, rowsPage, pages]);

  // 自动刷新：间隔 > 0 时定时重取「当前筛选 + 当前页码」的明细。
  //  - 走静默刷新（reload({silent:true})）：不置 loading——刷新按钮不转圈、
  //    表格与指标不压暗，也不会闪骨架；
  //  - 「实时」档（1 秒）只重取明细（rowsOnly）：模型清单很少变，每秒重取
  //    纯属浪费——手动刷新与其它档位照旧带清单；叠加守卫在 reload 内部
  //    （silent 轮在途时跳过，见 useLogsData）；
  //  - document.hidden 时跳过本次，避免后台空转查询——macOS WKWebView 里
  //    窗口被其它窗口完全遮住 / 窗口被 hide 同样置 hidden，隐藏期间整页
  //    不刷新，恢复可见由下方 visibilitychange 补刷 effect 立即补一次；
  //  - 间隔变化即重建定时器（依赖 refreshMs），切「关闭」由 cleanup 清掉，
  //    页面卸载（切到其他页）时同样清理。
  useEffect(() => {
    if (refreshMs <= 0) return;
    const timer = window.setInterval(() => {
      if (document.hidden) return;
      reload({
        silent: true,
        rowsOnly: refreshMs === REFRESH_MS_REALTIME,
      });
    }, refreshMs);
    return () => window.clearInterval(timer);
  }, [refreshMs, reload]);

  // 恢复可见补刷：窗口被完全遮住 / 隐藏（macOS WKWebView 里同样置
  // document.hidden）期间，上面的定时器一直跳过，隐藏期积压的轮次不会补跑
  // ——切回窗口时页面重新可见，但数据还停在隐藏前，要干等下一个刷新间隔
  // 才有新数据。监听 visibilitychange，变可见时若自动刷新未关闭、且距上次
  // 成功取数已超过 5 秒（或从未成功取到），立即静默补刷一次，切回窗口即可
  // 看到新行淡入；5 秒内的可见切换不重复触发。自动刷新关闭（refreshMs = 0）
  // 时尊重手动模式，不补刷。lastUpdatedAt 进依赖：每次成功取数后监听器带
  // 着新的基准时刻重建（与 DataCache 隐藏感知轮按 tick 重建同一思路）。
  useEffect(() => {
    if (refreshMs <= 0) return;
    const onVisible = () => {
      if (document.visibilityState !== "visible") return;
      if (lastUpdatedAt != null && Date.now() - lastUpdatedAt < VISIBLE_RELOAD_GAP_MS)
        return;
      reload({ silent: true });
    };
    document.addEventListener("visibilitychange", onVisible);
    return () => document.removeEventListener("visibilitychange", onVisible);
  }, [refreshMs, reload, lastUpdatedAt]);

  // 间隔下拉选项：关闭 / 实时 / 5 / 10 / 30 / 60 秒（选项顺序即
  // REFRESH_MS_OPTIONS；选中项由 value 匹配，组件自动带 ✓）
  const refreshOptions: DropdownOption[] = useMemo(
    () =>
      REFRESH_MS_OPTIONS.map((ms) => ({
        value: String(ms),
        label: refreshIntervalLabel(ms, t),
      })),
    [t]
  );
  // 当前档位文案（触发器与 title / aria 共用；值必在选项里，兜底为空串）
  const refreshLabel =
    refreshOptions.find((option) => option.value === String(refreshMs))?.label ??
    "";

  /**
   * 设备 id → 展示名（下拉选项 / 表格徽标 / 详情抽屉共用）：
   * - 本机（id === 同步配置的 device_id）：设备名 +「（本机）」后缀，缺名
   *   回退纯「本机」；
   * - 远端：设备清单里的 device_name，缺名 / 清单未就绪时回退 id 前 8 位。
   */
  const deviceLabel = useCallback(
    (deviceId: string): string => {
      if (deviceId === syncConfig?.device_id) {
        return syncConfig.device_name
          ? t("dashboard.logs.deviceLocalName", { name: syncConfig.device_name })
          : t("dashboard.overview.scope.local");
      }
      const info = devices.find((item) => item.device_id === deviceId);
      return info?.device_name || deviceId.slice(0, 8);
    },
    [syncConfig, devices, t]
  );

  // 设备下拉：全部设备 / 本机（带设备名）/ 当前同步身份已验证的远端设备
  // （排除本机与零记录，见 selectableRemoteDevices）。未验证的旧偏好不补进
  // 选项，避免显示上一身份的旧设备名/ID。
  const deviceOptions: DropdownOption[] = useMemo(() => {
    return [
      { value: "all", label: t("dashboard.overview.scope.all") },
      {
        value: "local",
        label: syncConfig?.device_id
          ? deviceLabel(syncConfig.device_id)
          : t("dashboard.overview.scope.local"),
      },
      ...selectableRemoteDevices(devices, syncConfig?.device_id).map(
        (item) => ({
          value: item.device_id,
          label: deviceLabel(item.device_id),
        })
      ),
    ];
  }, [devices, syncConfig, deviceLabel, t]);

  // 来源下拉：全部 + 各来源（显示名与总览页 agentLabel 同一份品牌元数据）
  const sourceOptions: DropdownOption[] = useMemo(
    () => [
      { value: "", label: t("dashboard.logs.sourceAll") },
      ...LOG_SOURCES.map((item) => ({ value: item, label: sourceLabel(item) })),
    ],
    [t]
  );

  // 模型下拉：全部 + 清单（带条数）；选中项若尚未进清单（清单还在取 / 该模型
  // 在当前条件下无请求），先补进选项，保证触发器不显示空串
  const modelOptions: DropdownOption[] = useMemo(() => {
    const options: DropdownOption[] = [
      { value: "", label: t("dashboard.logs.modelAll") },
      ...(models ?? []).map((item) => ({
        value: item.model_id,
        label: `${item.model_id} · ${formatCountLocale(item.count, locale)}`,
      })),
    ];
    if (model !== "" && !options.some((option) => option.value === model)) {
      options.push({ value: model, label: model });
    }
    return options;
  }, [models, model, t, locale]);

  // 当前时间范围展示名（分段高亮与卡片副标题共用）：自定义时显示区间摘要
  // 「MM-DD ~ MM-DD」，预设档取词典（前四项与总览页同一套 key）
  const rangeLabel = customRange
    ? formatRangeSummary(customRange.fromMs, customRange.toMs, locale)
    : t(LOGS_RANGES.find((item) => item.range === range)!.labelKey);

  // 卡片副标题：当前条件摘要（设备口径文案随筛选变化 + 点击行的说明，
  // 行内不再逐行提示）
  const cardSub = [
    rangeLabel,
    source ? sourceLabel(source) : t("dashboard.logs.sourceAll"),
    model || t("dashboard.logs.modelAll"),
    selectedDevice != null
      ? deviceLabel(selectedDevice)
      : scope === "all"
        ? t("dashboard.overview.scope.all")
        : t("dashboard.logs.localOnly"),
    t("dashboard.logs.rowHint"),
  ].join(" · ");

  // 设备 / 来源 / 模型筛选组：挪进表格卡片头右侧（Card 的 action）。设备
  // 下拉原在页头，按「页头精简」收进卡头（只影响这一张卡）；骨架、翻页
  // 越界提示、正常内容三种表格卡共用同一份，切换形态时筛选不跳动
  const filters = (
    <div className="db-logs-filters">
      {/* 设备筛选：全部设备 / 本机 / 各远端设备（对比页同款下拉；偏好独立
          存 zbar-logs-device，不影响总览页口径）。未启用多设备同步时禁用
          并固定本机口径（触发器仍显示当前生效项） */}
      <DropdownMenu
        label={t("dashboard.logs.deviceLabel")}
        ariaLabel={t("dashboard.logs.deviceLabel")}
        options={deviceOptions}
        value={effectiveDevice}
        onChange={changeDevice}
        disabled={!syncEnabled}
        /* 筛选生效（非默认「全部设备」口径——含「本机」）时触发器带激活态：
           主色描边 + 浅主色底，提示当前不是默认的合并口径（与总览页
           Agent 筛选、自定义区间生效时同一先例） */
        active={effectiveDevice !== "all"}
        /* 启用态 title 给当前选中项的完整设备名（触发器可能截断，
           与自动刷新下拉「完整语义放 title」同一先例）；禁用态说明
           为何固定本机口径 */
        title={
          syncEnabled
            ? t("dashboard.logs.deviceHint", {
                value:
                  deviceOptions.find(
                    (option) => option.value === effectiveDevice
                  )?.label ?? "",
              })
            : t("dashboard.overview.syncDisabledHint")
        }
      />
      <DropdownMenu
        label={t("dashboard.logs.sourceLabel")}
        ariaLabel={t("dashboard.logs.sourceLabel")}
        options={sourceOptions}
        value={source}
        onChange={changeSource}
      />
      <DropdownMenu
        label={t("dashboard.logs.modelLabel")}
        ariaLabel={t("dashboard.logs.modelLabel")}
        options={modelOptions}
        value={model}
        onChange={changeModel}
      />
    </div>
  );

  /** 无卡片状态（报错态 / 空态）下的筛选行：同一组 filters 原样包一层靠右
   *  容器（复用同一个 JSX 元素，卡片头里的那份不受影响），水平与竖直位置
   *  对齐正常状态卡头里的筛选——数据从有到无（或反向）切换时筛选不跳位；
   *  样式见 dashboard.css 的 .db-logs-filters-row */
  const looseFilters = (
    <div className="db-logs-filters-row">{filters}</div>
  );

  const isEmpty = !loading && error == null && total === 0;
  const filteredByModel = model !== "";
  // 远端一路失败（不可达 / 未启用同步 / 旧服务端 404）从来源名清单里拆出，
  // 单独成条把后果说清；具体设备口径下它是唯一来源——total 为 0 也要提示
  //（否则空表无解释），合并口径下已有本机数据、降级展示照常
  const remoteFailed = failedSources.includes("remote");
  const otherFailedSources = failedSources.filter((item) => item !== "remote");
  // 其余单源取数失败（库读失败 / 表缺失）但仍有数据：弱提示，不清空、不报错
  const showFailedHint =
    error == null && total > 0 && otherFailedSources.length > 0;
  const showRemoteHint =
    error == null && remoteFailed && (total > 0 || selectedDevice != null);

  /** 分页条：页码文案 / 按钮均以「已生效页码」为准（翻页等待期不领先数据） */
  const pager = (
    <div className="db-pager">
      <button
        type="button"
        className="db-btn db-btn--sm"
        disabled={rowsPage <= 1 || loading}
        onClick={() => setPage(Math.max(1, rowsPage - 1))}
      >
        ‹ {t("dashboard.logs.pagePrev")}
      </button>
      <span className="db-pager__info num">
        {t("dashboard.logs.pageInfo", { page: rowsPage, total: pages })}
      </span>
      <button
        type="button"
        className="db-btn db-btn--sm"
        disabled={rowsPage >= pages || loading}
        onClick={() => setPage(Math.min(pages, rowsPage + 1))}
      >
        {t("dashboard.logs.pageNext")} ›
      </button>
      <span className="db-pager__total num">
        {t("dashboard.logs.pageTotal", {
          n: formatCountLocale(total, locale),
        })}
      </span>
    </div>
  );

  return (
    <div className="db-page db-logs-page">
      <header className="db-page__header">
        <PageTitleWithDesc title={t("dashboard.logs")} desc={t("dashboard.logs.desc")} />
        <div className="db-page__actions">
          {/* 「多久没更新」灰字：只在自动刷新「关闭」时显示——选了任何档位
              页面都在持续取数，无需提示陈旧度。放操作区最前：文字变长只往
              左长，右侧控件（含最右的导出）位置不动 */}
          <RefreshedAgo at={refreshMs === 0 ? lastUpdatedAt : null} />
          {/* 时间范围：单个触发按钮 + 弹出面板（四档预设收进面板顶部快捷行；
              本页不限制最早日期——后端存有全部历史请求记录，长历史由自定义
              区间覆盖）。设备下拉已挪进下方「请求明细」卡头（见 filters） */}
          <CustomRangeMenu
            value={customRange}
            onChange={changeCustom}
            triggerLabel={rangeLabel}
            ariaLabel={t("dashboard.logs.rangeLabel")}
            presets={LOGS_RANGES.map(({ range: presetRange, labelKey }) => ({
              label: t(labelKey),
              active: customRange == null && range === presetRange,
              onClick: () => changeRange(presetRange),
            }))}
          />
          {/* 刷新 + 自动刷新档位成组（4px，一组）：
              - 刷新按钮：「上次刷新 …」不再常驻页头，时间收进原生提示
                （title 与 aria-label 同值）；还没有成功取过数时只显示「刷新」；
              - 自动刷新窄下拉：触发器只显示当前档位（关闭 / 实时 / 5 / 10 /
                30 / 60 秒），时钟图标由外层容器 .hdr-autoref 定位叠加（不碰
                共用 DropdownMenu 的触发器内部结构），完整语义在
                title / aria-label（dashboard.logs.autoRefreshHint）；
                选择即生效并持久化（「实时」档静默刷新只重取明细） */}
          <span className="hdr-grp">
            <button
              type="button"
              className="db-btn"
              onClick={handleManualRefresh}
              disabled={loading}
              title={
                lastUpdatedAt != null
                  ? t("dashboard.refreshLastAt", {
                      time: timeText(lastUpdatedAt),
                    })
                  : t("common.refresh")
              }
              aria-label={
                lastUpdatedAt != null
                  ? t("dashboard.refreshLastAt", {
                      time: timeText(lastUpdatedAt),
                    })
                  : t("common.refresh")
              }
            >
              <RefreshIcon className={`h-3.5 w-3.5 ${loading ? "db-spin" : ""}`} />
              {t("common.refresh")}
            </button>
            <span className="hdr-autoref">
              <span className="hdr-refresh-ico" aria-hidden="true">
                <svg
                  viewBox="0 0 16 16"
                  width="13"
                  height="13"
                  fill="none"
                  stroke="currentColor"
                  strokeWidth="1.4"
                  strokeLinecap="round"
                >
                  <circle cx="8" cy="8" r="5.7" />
                  <path d="M8 5.1V8l2.1 1.5" />
                </svg>
              </span>
              <DropdownMenu
                className="hdr-autoref__dd"
                options={refreshOptions}
                value={String(refreshMs)}
                onChange={(next) => changeRefreshMs(Number(next))}
                ariaLabel={t("dashboard.logs.autoRefreshHint", {
                  value: refreshLabel,
                })}
                title={t("dashboard.logs.autoRefreshHint", {
                  value: refreshLabel,
                })}
              />
            </span>
          </span>
          {/* 明细导出：CSV / JSON 两种格式，口径与当前筛选完全一致 */}
          <DropdownMenu
            label={
              exporting ? t("dashboard.logs.exporting") : t("dashboard.logs.export")
            }
            ariaLabel={t("dashboard.logs.export")}
            options={[
              { value: "csv", label: t("dashboard.logs.exportCsv") },
              { value: "json", label: t("dashboard.logs.exportJson") },
            ]}
            value=""
            onChange={(next) => void handleExport(next === "json" ? "json" : "csv")}
            disabled={exporting != null || !dataReady}
          />
        </div>
      </header>

      {/* 导出结果提示：写盘路径 / 失败原因 / 截断说明（有内容才出现） */}
      {exportStatus && (
        <div className="db-hintbar" title={exportStatus}>
          {exportStatus}
        </div>
      )}

      {/* 设备 / 来源 / 模型筛选：正常状态挪进表格卡片头右侧（骨架 / 越界 /
          正常内容三种卡片共用同一份筛选组）；报错态 / 空态没有卡片，同一份
          筛选包一层单独成行（looseFilters，见上方定义），随时可切设备 */}

      {/* 汇总指标行：当前筛选条件下的全范围聚合（与表格同一次请求返回） */}
      <LogsMetrics summary={summary} loading={loading} currency={currency} />

      {/* 取数失败弱提示（对齐总览页 partialFailures 惯例：弱提示条，不清空、
          不打断）。"remote" 单独成条说清后果：合并口径已降级为纯本机展示；
          具体设备口径下它是唯一来源（total 0 时空表的唯一解释）；其余单源
          失败仍有数据时才提示「数据可能不完整」 */}
      {/* 同步未启用：说明为何设备筛选固定在「本机」（与总览页同款弱提示条；
          等同步配置读毕再显示，读配置期间不闪提示）。远端取数失败的降级
          提示见下方两条，互不覆盖 */}
      {syncReady && !syncEnabled && (
        <div className="db-hintbar">
          {t("dashboard.overview.syncDisabledHint")}
        </div>
      )}
      {showFailedHint && (
        <div className="db-hintbar">
          {t("dashboard.logs.partialFailures", {
            names: otherFailedSources.map((item) => sourceLabel(item)).join(" · "),
          })}
        </div>
      )}
      {showRemoteHint && (
        <div className="db-hintbar">
          {selectedDevice != null && total === 0
            ? t("dashboard.logs.remoteUnreachableDevice")
            : t("dashboard.logs.remoteDegraded")}
        </div>
      )}

      {error != null ? (
        /* 错误态：单一提示块（原因 + 重试），不再叠加 AlertBanner 重复同一句
           错误；形态与总览页的 .db-errorstate 一致。提示块上方保留筛选行
           （设备偏好持久化：选中的远端设备连不上时，仍可在此切走，不会
           被困在该设备的报错态里） */
        <>
          {looseFilters}
          <div className="db-errorstate">
            <div className="db-errorstate__title">
              {t("dashboard.logs.errorTitle")}
            </div>
            <div className="db-errorstate__reason">
              {t("dashboard.logs.errorReason", { error })}
            </div>
            <button
              type="button"
              className="db-btn"
              onClick={handleManualRefresh}
              disabled={loading}
            >
              <RefreshIcon className={`h-3.5 w-3.5 ${loading ? "db-spin" : ""}`} />
              {t("dashboard.logs.retry")}
            </button>
          </div>
        </>
      ) : loading && rows.length === 0 ? (
        /* 首载 / 筛选切换后无旧数据：表格骨架（行数与每页条数一致）；
           卡头同样挂筛选组，数据到达前后筛选位置不跳 */
        <Card
          title={t("dashboard.logs.tableTitle")}
          sub={cardSub}
          className="db-logs-card"
          action={filters}
        >
          <LogTableSkeleton />
        </Card>
      ) : isEmpty ? (
        /* 空态与总览页同款：作为页面的直接子元素（大窗字号覆盖只作用于
           .db-page 的直接子元素），不套卡片。模型 / 设备筛选各自有专属空态
           （专属标题 + 一键清除动作，照模型空态先例）；设备空态与远端不可达
           的提示条互不覆盖——不可达的后果走上方 db-hintbar，这里只说「该设备
           在此范围内无记录」并给一键切回全部设备。提示块上方保留筛选行：
           来源 / 模型 / 设备都能直接换（来源筛空时原先进「清除」入口都没有），
           空态本身仍是 .db-page 直接子元素（fragment 不产生 DOM 包裹） */
        <>
          {looseFilters}
          {filteredByModel ? (
          <EmptyState
            title={t("dashboard.logs.emptyModelTitle")}
            hint={t("dashboard.logs.emptyModelHint", { model })}
            action={
              <button type="button" className="db-btn mt-1" onClick={clearModel}>
                {t("dashboard.logs.clearModel")}
              </button>
            }
          />
        ) : selectedDevice != null ? (
          <EmptyState
            title={t("dashboard.logs.emptyDeviceTitle", {
              name: deviceLabel(selectedDevice),
            })}
            hint={t("dashboard.logs.emptyDeviceHint")}
            action={
              <button
                type="button"
                className="db-btn mt-1"
                onClick={() => changeDevice("all")}
              >
                {t("dashboard.logs.viewAllDevices")}
              </button>
            }
          />
        ) : (
          <EmptyState
            title={t("dashboard.logs.emptyTitle")}
            hint={t("dashboard.logs.emptyHint")}
            action={
              <button
                type="button"
                className="db-btn mt-1"
                onClick={handleManualRefresh}
              >
                {t("dashboard.logs.retry")}
              </button>
            }
          />
        )
        }
        </>
      ) : rows.length === 0 ? (
        /* total > 0 但当前页没有行：深页 / 页码越界回收帧 / 归并切片的边界，
           给一行行内提示（分页条保留，可直接退回上一页） */
        <Card
          title={t("dashboard.logs.tableTitle")}
          sub={cardSub}
          className="db-logs-card"
          action={filters}
        >
          <div className="db-empty">{t("dashboard.logs.pageEmptyHint")}</div>
          {pager}
        </Card>
      ) : (
        <Card
          title={t("dashboard.logs.tableTitle")}
          sub={cardSub}
          className="db-logs-card"
          action={filters}
        >
          <LogTable
            rows={rows}
            nowMs={nowMs}
            currency={currency}
            busy={busy}
            /* 表内这批行所属的页码 + 视图键（rowsViewKey = 这批行生效时的
               筛选 + 页码，useLogsData 只在成功时更新）：刷新行动画只认
               「同一查询、第 1 页、取数已结束」——切筛选 / 翻页 / 首载不播 */
            page={rowsPage}
            viewKey={rowsViewKey}
            deviceLabel={deviceLabel}
            /* 筛选到具体设备时整表同一设备，逐行设备徽标无信息量——传入选中
               id 供表格抑制该设备行的徽标（见 LogTable selectedDevice） */
            selectedDevice={selectedDevice ?? undefined}
            onOpen={setActive}
          />
          {pager}
        </Card>
      )}

      {active && (
        <RequestDetailDrawer
          row={active}
          currency={currency}
          deviceLabel={deviceLabel}
          /* 当前范围里出现过的模型（按请求数降序）：等价花费的默认对比集 */
          modelIds={models?.map((item) => item.model_id) ?? []}
          onClose={() => setActive(null)}
        />
      )}
    </div>
  );
}
