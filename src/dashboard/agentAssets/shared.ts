/**
 * 「Agent 与 Skill」页共用常量、配置表与纯工具函数。
 *
 * 供 AgentAssetsPage、ToolTabs 与 BatchDialog 共享，避免重复实现。
 */
import { useEffect } from "react";
import type { CSSProperties } from "react";
import type { BrandIconName } from "../../BrandIcon";
import type { MessageKey, TFn } from "../../i18n";
import { listRemoteAgentAssets } from "../../api";
import type {
  AssetErrorInfo,
  AssetKind,
  AssetScope,
  CapabilityEntry,
  DiscoveredAsset,
  RemoteAsset,
} from "../../api";

// ===== 工具、类型与作用域配置表 =====

/** 工具展示顺序、品牌全名、页签短名与 BrandIcon 映射（品牌名不翻译，与全站口径一致）。 */
export const TOOL_ORDER: readonly {
  id: string;
  name: string;
  tabName: string;
  brand?: BrandIconName;
}[] = [
  { id: "zcode", name: "ZCode", tabName: "ZCode", brand: "zai" },
  { id: "codex", name: "Codex", tabName: "Codex", brand: "codex" },
  { id: "claude", name: "Claude Code", tabName: "Claude Code", brand: "claude" },
  { id: "kimi", name: "Kimi Code", tabName: "Kimi Code", brand: "kimi" },
  // 全站 BrandIcon 的 OpenCode 官方 mark 键名为 "opencodego"（见 ModelSpeedPanel / logs/model）
  { id: "opencode", name: "OpenCode", tabName: "OpenCode", brand: "opencodego" },
  {
    id: "dsh",
    name: "DeepSeek Harness",
    tabName: "DeepSeek",
    brand: "dsh",
  },
  { id: "minimax", name: "MiniMax Code", tabName: "MiniMax", brand: "minimax" },
];

/** 资源类型配置表（所有类型遍历与标签均读此表）。 */
export const KIND_DEFS: readonly { id: AssetKind; labelKey: MessageKey }[] = [
  { id: "agent", labelKey: "dashboard.agentAssets.select.kindAgent" },
  { id: "skill", labelKey: "dashboard.agentAssets.select.kindSkill" },
  { id: "prompt", labelKey: "dashboard.agentAssets.select.kindPrompt" },
];

export const SCOPE_ORDER: readonly AssetScope[] = ["user", "project"];

/** 项目根候选下拉的 id（<datalist>） */
export const PROJECT_DATALIST_ID = "agenthud-agent-assets-projects";

// ===== 通用样式常量 =====

export const dimText: CSSProperties = { color: "var(--db-text-dim)" };

/** 表单控件统一外观（复用 --db-* 变量，亮暗自动翻转）。 */
export const selectClass =
  "h-[30px] rounded-[9px] border border-[var(--db-control-border)] bg-[var(--db-control-bg)] px-2 text-[12px] text-[var(--db-text)] outline-none transition-colors hover:bg-[var(--db-control-bg-hover)] focus:border-[var(--db-cal-accent-border)] focus:bg-[var(--db-card-bg)]";

export const inputClass =
  "h-[30px] rounded-[9px] border border-[var(--db-control-border)] bg-[var(--db-control-bg)] px-2 text-[12px] text-[var(--db-text)] outline-none transition-colors hover:bg-[var(--db-control-bg-hover)] focus:border-[var(--db-cal-accent-border)] focus:bg-[var(--db-card-bg)]";

// ===== 格式化与标签 =====

/** 字节数展示（契约容量一律按二进制单位 KiB/MiB/GiB）。 */
export function formatBytes(n: number): string {
  if (!Number.isFinite(n) || n < 0) return "—";
  if (n < 1024) return `${Math.round(n)} B`;
  const units = ["KiB", "MiB", "GiB", "TiB"];
  let value = n;
  let idx = -1;
  do {
    value /= 1024;
    idx += 1;
  } while (value >= 1024 && idx < units.length - 1);
  return `${value >= 100 ? value.toFixed(0) : value.toFixed(1)} ${units[idx]}`;
}

/** 本地时区绝对时间（YYYY-MM-DD HH:mm:ss），资源版本/更新时间展示用。 */
export function formatDateTime(ms: number): string {
  if (!Number.isFinite(ms) || ms <= 0) return "—";
  const d = new Date(ms);
  const p = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(
    d.getHours()
  )}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
}

/** 哈希缩写（完整值放 title）。 */
export function shortHash(hash: string): string {
  if (!hash) return "—";
  return hash.length > 16 ? `${hash.slice(0, 16)}…` : hash;
}

export function toolDisplayName(toolId: string): string {
  return TOOL_ORDER.find((item) => item.id === toolId)?.name ?? toolId;
}

export function kindLabel(t: TFn, kind: AssetKind): string {
  const def = KIND_DEFS.find((item) => item.id === kind);
  return def ? t(def.labelKey) : kind;
}

export function scopeLabel(t: TFn, scope: AssetScope): string {
  return scope === "user"
    ? t("dashboard.agentAssets.select.scopeUser")
    : t("dashboard.agentAssets.select.scopeProject");
}

/** 远端返回的 kind/scope 是字符串透传（未知值原样显示，不报错）。 */
export function remoteKindLabel(t: TFn, kind: string): string {
  const def = KIND_DEFS.find((item) => item.id === kind);
  return def ? t(def.labelKey) : kind;
}

export function remoteScopeLabel(t: TFn, scope: string): string {
  if (scope === "user") return t("dashboard.agentAssets.select.scopeUser");
  if (scope === "project") {
    return t("dashboard.agentAssets.select.scopeProject");
  }
  return scope;
}

// ===== 能力矩阵纯判断 =====

/** 是否整款工具的占位条目（DSH / MiniMax pending）。 */
export function isToolPending(
  capabilities: CapabilityEntry[] | null,
  toolId: string
): boolean {
  if (!capabilities) return false;
  const caps = capabilities.filter((c) => c.tool === toolId);
  return caps.length > 0 && caps.every((c) => c.status !== "verified");
}

/** 远端行对应的能力条目（同时按 native_format 过滤，避免同工具多格式误判）。 */
export function capsForRemote(
  capabilities: CapabilityEntry[] | null,
  asset: RemoteAsset
): CapabilityEntry[] {
  return (
    capabilities?.filter(
      (c) =>
        c.tool === asset.tool &&
        c.kind === asset.kind &&
        c.native_format === asset.native_format
    ) ?? []
  );
}

/** 远端资源是否可原生导出。 */
export function isRemoteExportable(
  capabilities: CapabilityEntry[] | null,
  asset: RemoteAsset
): boolean {
  if (!capabilities) return true; // 能力未加载：先允许，命令失败会报错
  const caps = capsForRemote(capabilities, asset);
  if (caps.length === 0) return true; // 未知 tool/kind/format 容忍（契约 §2.3）
  return caps.some((c) => c.status === "verified" && c.native_exportable);
}

/** 内联/旧 YAML 只能下载后手动合并/加载，前端直接置灰（不等后端拒绝）。 */
export function installBlockedByFormat(asset: RemoteAsset): boolean {
  return (
    asset.native_format === "jsonc-inline" ||
    asset.native_format === "yaml-legacy"
  );
}

/** 远端资源支持自动安装的作用域列表。 */
export function installableScopes(
  capabilities: CapabilityEntry[] | null,
  asset: RemoteAsset
): AssetScope[] {
  if (!capabilities || installBlockedByFormat(asset)) return [];
  return capsForRemote(capabilities, asset)
    .filter((c) => c.status === "verified" && c.installable)
    .map((c) => c.scope);
}

/** 该工具未在本机实测（verified_versions 全空）：安装弹层展示知情提示。 */
export function toolUnverified(
  capabilities: CapabilityEntry[] | null,
  asset: RemoteAsset
): boolean {
  const caps = capsForRemote(capabilities, asset);
  return caps.length > 0 && caps.every((c) => c.verified_versions.length === 0);
}

// ===== 错误处理、幂等键与匹配查询 =====

/**
 * Tauri 错误归一：契约命令的 Err 是 `{code,message,details?}` 对象；
 * 命令未注册 / ACL 拒绝等宿主错误是字符串。两类都折成统一形状，
 * 前端只按 code 分支（字符串错误归 UNKNOWN，保留原文供展示）。
 */
export function toAssetError(e: unknown): AssetErrorInfo {
  if (e && typeof e === "object" && "code" in e) {
    const obj = e as {
      code?: unknown;
      message?: unknown;
      details?: unknown;
    };
    return {
      code: typeof obj.code === "string" ? obj.code : "INTERNAL",
      message: typeof obj.message === "string" ? obj.message : "",
      details:
        obj.details && typeof obj.details === "object"
          ? (obj.details as Record<string, unknown>)
          : undefined,
    };
  }
  return {
    code: "UNKNOWN",
    message: typeof e === "string" ? e : String(e),
  };
}

/** 错误提示正文：在通用错误码上追加本地化引导，后端 message 原样保留。 */
export function errorText(t: TFn, err: AssetErrorInfo): string {
  const base = err.message;
  switch (err.code) {
    case "UNAUTHORIZED":
      return `${t("dashboard.agentAssets.error.unauthorized")} ${base}`;
    case "OLD_SERVER_UNSUPPORTED":
      return `${t("dashboard.agentAssets.error.oldServer")} ${base}`;
    case "NETWORK_ERROR":
      return `${t("dashboard.agentAssets.error.network")} ${base}`;
    case "ADAPTER_NOT_FOUND":
      return `${t("dashboard.agentAssets.error.adapter")} ${base}`;
    default:
      return base || t("dashboard.agentAssets.server.unknown");
  }
}

/** 命令未提供（C/D 未合并 / ACL 拒绝）时给出人读引导，其余错误保持原样。 */
export function actionErrorText(t: TFn, err: AssetErrorInfo): string {
  const lower = err.message.toLowerCase();
  if (
    err.code === "NOT_IMPLEMENTED" ||
    (err.code === "UNKNOWN" &&
      (lower.includes("not found") ||
        lower.includes("not allowed") ||
        lower.includes("not registered")))
  ) {
    return t("dashboard.agentAssets.transfer.commandUnavailable", {
      error: err.message,
    });
  }
  return errorText(t, err);
}

/** 从 details 读数值（409 的 current_version 等）。 */
export function numberDetail(err: AssetErrorInfo, key: string): number | null {
  const raw = err.details?.[key];
  if (typeof raw === "number" && Number.isFinite(raw)) return raw;
  if (typeof raw === "string" && raw.trim() !== "") {
    const n = Number(raw);
    if (Number.isFinite(n)) return n;
  }
  return null;
}

/** UUIDv4：创建资源的幂等键（断网重试必须复用；仅在重新预览/另存为新资源时换新）。 */
export function newRequestId(): string {
  try {
    if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
      return crypto.randomUUID();
    }
  } catch {
    /* 极老 WebView 无 randomUUID：走下方手工生成 */
  }
  const bytes = new Uint8Array(16);
  try {
    if (typeof crypto !== "undefined" && crypto.getRandomValues) {
      crypto.getRandomValues(bytes);
    } else {
      throw new Error("no crypto");
    }
  } catch {
    for (let i = 0; i < bytes.length; i += 1) {
      bytes[i] = Math.floor(Math.random() * 256);
    }
  }
  // RFC 4122 version 4 variant
  bytes[6] = (bytes[6] & 0x0f) | 0x40;
  bytes[8] = (bytes[8] & 0x3f) | 0x80;
  const hex = Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(
    16,
    20
  )}-${hex.slice(20)}`;
}

/** 资源唯一键（发现列表 / inspect 展开态共用）。 */
export function assetKey(asset: DiscoveredAsset): string {
  return `${asset.tool}\u0000${asset.kind}\u0000${asset.scope}\u0000${asset.native_id}`;
}

/** 查同名远端资源（上传时判断走 POST 新建还是 PUT 更新）。 */
export async function findRemoteMatches(
  asset: DiscoveredAsset
): Promise<RemoteAsset[]> {
  const page = await listRemoteAgentAssets({
    tool: asset.tool,
    kind: asset.kind,
    scope: asset.scope,
    q: asset.native_id,
    pageSize: 100,
  });
  return page.items.filter(
    (item) =>
      item.tool === asset.tool &&
      item.kind === asset.kind &&
      item.native_id === asset.native_id &&
      item.origin_scope === asset.scope
  );
}

/** 路径是否为绝对路径（Windows 盘符 X:\ 或 X:/、UNC \\server\share 或 Unix /）。 */
export function isAbsolutePath(raw: string): boolean {
  const p = raw.trim();
  if (!p) return false;
  return /^[a-zA-Z]:[\\/]/.test(p) || /^\\\\[^\\]/.test(p) || p.startsWith("/");
}

/** Escape 关闭弹层（与 AccountsPage 的 ConfirmDialog 同款）。 */
export function useEscape(active: boolean, onClose: () => void) {
  useEffect(() => {
    if (!active) return;
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") onClose();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [active, onClose]);
}
