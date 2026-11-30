/**
 * 「Agent 与 Skill」页顶部工具页签与作用域控制区：
 * - 一级带品牌图标的工具页签（db-seg 范式，pending 工具置灰不可点并提示）
 * - 类型分段（读 KIND_DEFS 配置表）× 作用域分段（用户级 / 项目级）+ 扫描按钮
 * - 项目级时展示项目根输入（datalist 补全 + 选择目录）
 * - 能力四档 chips、notes 与阻塞原因提示
 */
import { BrandIcon } from "../../BrandIcon";
import { useI18n } from "../../i18n";
import type { AssetKind, AssetScope, CapabilityEntry } from "../../api";
import {
  dimText,
  inputClass,
  isToolPending,
  KIND_DEFS,
  PROJECT_DATALIST_ID,
  SCOPE_ORDER,
  scopeLabel,
  TOOL_ORDER,
} from "./shared";

/** 能力四档小徽标：开 = 绿色实义；关 = 灰底删除线（title 说明不可用）。 */
function CapChip({ on, label }: { on: boolean; label: string }) {
  const { t } = useI18n();
  return (
    <span
      className={`rounded-full px-2 py-0.5 text-[10px] font-medium ${
        on
          ? "bg-emerald-500/12 text-emerald-700"
          : "bg-[var(--db-track)] text-[var(--db-text-dim)] line-through"
      }`}
      title={on ? undefined : t("dashboard.agentAssets.select.capOffHint")}
    >
      {on ? "✓" : "✕"} {label}
    </span>
  );
}

export function ToolTabs({
  capabilities,
  entry,
  tool,
  kind,
  scope,
  projectRoot,
  knownProjects,
  canScan,
  localLoading,
  scanBlockedReason,
  dirPickerHint,
  onSelectTool,
  onSelectKind,
  onSelectScope,
  onProjectRootChange,
  onPickProjectRoot,
  onScan,
}: {
  capabilities: CapabilityEntry[] | null;
  entry: CapabilityEntry | null;
  tool: string;
  kind: AssetKind;
  scope: AssetScope;
  projectRoot: string;
  knownProjects: string[] | null;
  canScan: boolean;
  localLoading: boolean;
  scanBlockedReason: string | null;
  dirPickerHint: string | null;
  onSelectTool: (toolId: string) => void;
  onSelectKind: (kind: AssetKind) => void;
  onSelectScope: (scope: AssetScope) => void;
  onProjectRootChange: (value: string) => void;
  onPickProjectRoot: () => void;
  onScan: () => void;
}) {
  const { t } = useI18n();

  return (
    <section
      className="db-card p-5"
      aria-label={t("dashboard.agentAssets.select.title")}
    >
      {/* 一级工具页签：带品牌图标，使用短名与紧凑内边距，支持窄窗自动换行 */}
      <div
        className="db-seg flex-wrap"
        role="group"
        aria-label={t("dashboard.agentAssets.select.tool")}
      >
        {TOOL_ORDER.map((item) => {
          const pending = isToolPending(capabilities, item.id);
          const active = tool === item.id;
          return (
            <button
              key={item.id}
              type="button"
              aria-pressed={active}
              disabled={pending}
              title={
                pending
                  ? `${item.name} · ${t("dashboard.agentAssets.select.adapterPending")}`
                  : item.name
              }
              className={`db-seg__btn h-[28px]! gap-1.5 px-2! ${
                active ? "db-seg__btn--active" : ""
              }`}
              onClick={() => {
                if (!pending) onSelectTool(item.id);
              }}
            >
              {item.brand ? (
                <BrandIcon
                  brand={item.brand}
                  className="h-3.5 w-3.5 shrink-0"
                />
              ) : (
                <span
                  aria-hidden="true"
                  className="inline-flex h-3.5 w-3.5 shrink-0 items-center justify-center rounded-sm bg-[var(--db-track)] text-[9px] font-bold"
                >
                  {item.tabName.slice(0, 1).toUpperCase()}
                </span>
              )}
              <span className="whitespace-nowrap">{item.tabName}</span>
              {pending && (
                <span
                  aria-hidden="true"
                  className="h-1.5 w-1.5 shrink-0 rounded-full bg-amber-500"
                />
              )}
            </button>
          );
        })}
      </div>

      {/* 类型分段 × 作用域分段 × 项目根 × 扫描按钮 */}
      <div className="mt-3 flex flex-wrap items-end gap-3">
        <div className="flex flex-col gap-1">
          <span className="text-[11px]" style={dimText}>
            {t("dashboard.agentAssets.select.kind")}
          </span>
          <div
            className="db-seg db-seg--sm"
            role="group"
            aria-label={t("dashboard.agentAssets.select.kind")}
          >
            {KIND_DEFS.map((def) => (
              <button
                key={def.id}
                type="button"
                className={`db-seg__btn ${
                  kind === def.id ? "db-seg__btn--active" : ""
                }`}
                onClick={() => onSelectKind(def.id)}
                aria-pressed={kind === def.id}
              >
                {t(def.labelKey)}
              </button>
            ))}
          </div>
        </div>

        <div className="flex flex-col gap-1">
          <span className="text-[11px]" style={dimText}>
            {t("dashboard.agentAssets.select.scope")}
          </span>
          <div
            className="db-seg db-seg--sm"
            role="group"
            aria-label={t("dashboard.agentAssets.select.scope")}
          >
            {SCOPE_ORDER.map((value) => (
              <button
                key={value}
                type="button"
                className={`db-seg__btn ${
                  scope === value ? "db-seg__btn--active" : ""
                }`}
                onClick={() => onSelectScope(value)}
                aria-pressed={scope === value}
              >
                {scopeLabel(t, value)}
              </button>
            ))}
          </div>
        </div>

        {scope === "project" && (
          <label className="flex min-w-[220px] flex-1 flex-col gap-1">
            <span className="text-[11px]" style={dimText}>
              {t("dashboard.agentAssets.select.projectRoot")}
            </span>
            <div className="flex items-center gap-2">
              <input
                type="text"
                className={`${inputClass} flex-1`}
                value={projectRoot}
                list={PROJECT_DATALIST_ID}
                placeholder={t(
                  "dashboard.agentAssets.select.projectRootPlaceholder"
                )}
                onChange={(event) => onProjectRootChange(event.target.value)}
                onKeyDown={(event) => {
                  if (event.key === "Enter") onScan();
                }}
              />
              <button
                type="button"
                className="db-btn db-btn--sm"
                onClick={onPickProjectRoot}
              >
                {t("dashboard.agentAssets.select.chooseDir")}
              </button>
            </div>
          </label>
        )}

        <div className="ml-auto flex items-center">
          <button
            type="button"
            className="db-btn db-btn--sm db-btn--primary"
            onClick={onScan}
            disabled={!canScan || localLoading}
          >
            {localLoading
              ? t("dashboard.agentAssets.select.scanning")
              : t("dashboard.agentAssets.select.scan")}
          </button>
        </div>
      </div>

      {/* 项目根候选（datalist 常驻：安装弹层选项目级时同样可用） */}
      <datalist id={PROJECT_DATALIST_ID}>
        {(knownProjects ?? []).map((path) => (
          <option key={path} value={path} />
        ))}
      </datalist>

      {/* 能力四档（按当前 工具 × 类型 × 作用域；notes 收进问号提示按钮） */}
      <div className="mt-3 flex flex-wrap items-center gap-2">
        <span className="inline-flex items-center gap-1 text-[11px]" style={dimText}>
          <span>{t("dashboard.agentAssets.select.capabilities")}:</span>
          {entry?.notes && (
            <button
              type="button"
              className="db-page__help"
              title={entry.notes}
              aria-label={entry.notes}
            >
              ?
            </button>
          )}
        </span>
        {entry ? (
          <>
            <CapChip
              on={entry.scannable}
              label={t("dashboard.agentAssets.select.capScannable")}
            />
            <CapChip
              on={entry.archivable}
              label={t("dashboard.agentAssets.select.capArchivable")}
            />
            <CapChip
              on={entry.native_exportable}
              label={t("dashboard.agentAssets.select.capNativeExportable")}
            />
            <CapChip
              on={entry.installable}
              label={t("dashboard.agentAssets.select.capInstallable")}
            />
            {entry.status !== "verified" && (
              <span className="rounded-full bg-amber-500/15 px-2 py-0.5 text-[10px] font-medium text-amber-700">
                {t("dashboard.agentAssets.select.pending")}
              </span>
            )}
          </>
        ) : (
          <span className="text-[11px]" style={dimText}>
            {capabilities
              ? t("dashboard.agentAssets.select.unsupported")
              : t("common.loading")}
          </span>
        )}
      </div>

      {scanBlockedReason && capabilities && (
        <p className="mt-1 text-[11px]" style={dimText}>
          {scanBlockedReason}
        </p>
      )}
      {dirPickerHint && (
        <p className="mt-1 text-[11px]" style={dimText}>
          {dirPickerHint}
        </p>
      )}
    </section>
  );
}
