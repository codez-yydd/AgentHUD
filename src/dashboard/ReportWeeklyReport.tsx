/**
 * 主窗口用量报告里的低干扰「脱敏周报」入口与手动预览弹层。
 *
 * 周报固定使用近 7 个本地自然日（含今天）与此前 7 天，不读取原报告范围；
 * 只在用户打开预览后才调用既有缓存/失败重试聚合 IPC，按当前可见 Agent
 * 与仅本机白名单查询。关闭、筛选变化或刷新后旧响应立即失效；只有用户手动
 * 点击才复制或保存，保存失败只显示固定文案，不展示路径/错误原文。
 */
import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type MouseEvent as ReactMouseEvent,
  type RefObject,
} from "react";
import { createPortal } from "react-dom";
import { writeText } from "@tauri-apps/plugin-clipboard-manager";
import { fetchReportCacheComparison, saveReport } from "../api";
import type { AgentVisibility } from "../agentVisibility";
import { useI18n } from "../i18n";
import { BtnPrimary, BtnSecondary } from "../layout";
import type { CacheHitComparison, Currency } from "../types";
import {
  comparisonDateRange,
  type ReportComparisonPeriod,
} from "./reportCacheComparison";
import {
  buildWeeklyReportMarkdown,
  copyWeeklyReportMarkdown,
  reportWeeklyPeriod,
  saveWeeklyReportMarkdown,
  weeklyReportActionIsCurrent,
  weeklyReportScope,
  type WeeklyReportScope,
} from "./reportWeekly";

export interface ReportWeeklyReportProps {
  agentVisibility: AgentVisibility;
  agentScope: string;
  currency: Currency;
  /** 本机报告刷新完成且价格已加载后，周报才读取本机汇总。 */
  ready: boolean;
  /** 报告页刷新计数；变化时旧周报数据立即失效并重新按需查询。 */
  refreshToken: number;
  /** 当前价格表指纹；价格改变后旧费用不能继续显示。 */
  pricingKey: string;
}

type WeeklyReportState = {
  key: string;
  data: CacheHitComparison | null;
  loading: boolean;
  error: boolean;
};
type WeeklyActionStatus = "copied" | "copyError" | "saved" | "saveError" | null;

export interface WeeklyReportPreviewDialogProps {
  period: ReportComparisonPeriod | null;
  scope: WeeklyReportScope;
  markdown: string | null;
  waiting: boolean;
  loading: boolean;
  failed: boolean;
  statusText: string;
  actionsDisabled: boolean;
  onCopy: () => void | Promise<void>;
  onSave: () => void | Promise<void>;
  onClose: () => void;
  dialogRef: RefObject<HTMLDivElement | null>;
  closeRef: RefObject<HTMLButtonElement | null>;
}

/**
 * 预览弹层的纯展示部分（打开时由入口挂载；只有手动点击按钮才会复制/保存）。
 * 预览严格渲染父级传入的同一 `markdown` 字符串。
 */
export function WeeklyReportPreviewDialog({
  period,
  scope,
  markdown,
  waiting,
  loading,
  failed,
  statusText,
  actionsDisabled,
  onCopy,
  onSave,
  onClose,
  dialogRef,
  closeRef,
}: WeeklyReportPreviewDialogProps) {
  const { t } = useI18n();
  const scopeAgentsText =
    scope.visibleAgents.length > 0
      ? scope.visibleAgents.join(", ")
      : t("report.weekly.noLocalAgents");
  const onBackdropMouseDown = (event: ReactMouseEvent<HTMLDivElement>) => {
    if (event.target === event.currentTarget) onClose();
  };
  return (
    <div
      className="weekly-report__backdrop"
      role="presentation"
      onMouseDown={onBackdropMouseDown}
    >
      <div
        ref={dialogRef}
        className="weekly-report__dialog"
        role="dialog"
        aria-modal="true"
        aria-labelledby="weekly-report-title"
        aria-describedby="weekly-report-description"
        tabIndex={-1}
      >
        <div className="weekly-report__head">
          <div className="weekly-report__heading">
            <h2 id="weekly-report-title" className="weekly-report__title">
              {t("report.weekly.previewTitle")}
            </h2>
            <p id="weekly-report-description" className="weekly-report__hint">
              {t("report.weekly.independent")}
            </p>
          </div>
          <button
            ref={closeRef}
            type="button"
            className="weekly-report__close"
            onClick={onClose}
            aria-label={t("report.weekly.close")}
            title={t("report.weekly.close")}
          >
            ×
          </button>
        </div>

        <div className="weekly-report__scope">
          <span className="weekly-report__pill">
            {t("report.weekly.currentRange", {
              range: period
                ? comparisonDateRange(period.currentFromMs, period.currentToMs)
                : "—",
            })}
          </span>
          <span className="weekly-report__pill">
            {t("report.weekly.previousRange", {
              range: period
                ? comparisonDateRange(period.previousFromMs, period.previousToMs)
                : "—",
            })}
          </span>
          <span className="weekly-report__pill">
            {t("report.weekly.scopeAgents", { agents: scopeAgentsText })}
          </span>
          <span className="weekly-report__pill weekly-report__pill--local">
            {t("report.weekly.scopeLocal")}
          </span>
          {scope.cursorVisible && (
            <span className="weekly-report__limit">
              {t("report.weekly.cursorExcluded")}
            </span>
          )}
        </div>

        <div className="weekly-report__body">
          {waiting ? (
            <div className="weekly-report__notice">
              {t("report.weekly.waiting")}
            </div>
          ) : failed || !period ? (
            <div className="weekly-report__notice weekly-report__notice--error">
              {t("report.weekly.loadError")}
            </div>
          ) : loading ? (
            <div className="weekly-report__notice">
              {t("report.weekly.loading")}
            </div>
          ) : markdown ? (
            <pre
              className="weekly-report__markdown"
              aria-label={t("report.weekly.previewLabel")}
              tabIndex={0}
            >
              {markdown}
            </pre>
          ) : (
            <div className="weekly-report__notice">
              {t("report.weekly.loading")}
            </div>
          )}
        </div>

        <div className="weekly-report__foot">
          <div className="weekly-report__status" role="status" aria-live="polite">
            {statusText}
          </div>
          <div className="weekly-report__actions">
            <BtnSecondary
              onClick={onCopy}
              disabled={actionsDisabled}
            >
              {t("report.weekly.copy")}
            </BtnSecondary>
            <BtnPrimary
              onClick={onSave}
              disabled={actionsDisabled || !period}
            >
              {t("report.weekly.save")}
            </BtnPrimary>
          </div>
        </div>
      </div>
    </div>
  );
}

export function ReportWeeklyReport({
  agentVisibility,
  agentScope,
  currency,
  ready,
  refreshToken,
  pricingKey,
}: ReportWeeklyReportProps) {
  const { t, locale } = useI18n();
  const [open, setOpen] = useState(false);
  const [openedAt, setOpenedAt] = useState(0);
  const [openedSeq, setOpenedSeq] = useState(0);
  const [weeklyState, setWeeklyState] = useState<WeeklyReportState | null>(null);
  const [status, setStatus] = useState<WeeklyActionStatus>(null);
  const [busy, setBusy] = useState(false);
  const entryRef = useRef<HTMLButtonElement>(null);
  const dialogRef = useRef<HTMLDivElement>(null);
  const closeRef = useRef<HTMLButtonElement>(null);
  const previewGenerationRef = useRef(0);
  const previewKeyRef = useRef("");

  const scope = useMemo(
    () => weeklyReportScope(agentVisibility, agentScope),
    [agentVisibility, agentScope]
  );
  const allowedSources = scope.allowedSources;
  const allowedSourcesKey = allowedSources.join(",");
  const hasLocalSources = allowedSources.length > 0;
  const period = useMemo(
    () => (open ? reportWeeklyPeriod(openedAt) : null),
    [open, openedAt]
  );
  const weeklyKey = period
    ? `${openedSeq}:${period.currentFromMs}:${period.currentToMs}:${period.previousFromMs}:${period.previousToMs}:${allowedSourcesKey}:${ready ? 1 : 0}:${refreshToken}:${pricingKey}`
    : "";
  // Include locale/currency in the preview identity even though they do not
  // refetch data: an in-flight copy/save of the old rendered text must not
  // overwrite the confirmation/busy state of the newly rendered preview.
  const previewKey = weeklyKey ? `${weeklyKey}:${currency}:${locale}` : "";
  previewKeyRef.current = previewKey;

  // Only fetch after a manual open and only after the local report refresh is
  // complete. Keyed cancellation makes late responses unable to replace a
  // newer selection, range, price table or refresh generation.
  useEffect(() => {
    if (!open || !period || !ready) {
      setWeeklyState(null);
      return;
    }
    if (!hasLocalSources) {
      setWeeklyState(null);
      return;
    }
    let cancelled = false;
    setWeeklyState({ key: weeklyKey, data: null, loading: true, error: false });
    fetchReportCacheComparison({
      from_ms: period.currentFromMs,
      to_ms: period.currentToMs,
      prev_from_ms: period.previousFromMs,
      prev_to_ms: period.previousToMs,
      sources: allowedSources,
    })
      .then((data) => {
        if (!cancelled) {
          setWeeklyState({ key: weeklyKey, data, loading: false, error: false });
        }
      })
      .catch(() => {
        if (!cancelled) {
          setWeeklyState({ key: weeklyKey, data: null, loading: false, error: true });
        }
      });
    return () => {
      cancelled = true;
    };
  }, [
    open,
    ready,
    hasLocalSources,
    period,
    weeklyKey,
    allowedSourcesKey,
  ]);

  // Status belongs to one preview/session; a filter/range/refresh switch
  // must not leave an old "copied/saved" confirmation on screen.
  useEffect(() => {
    // A different preview generation (filter, refresh, price, locale, currency,
    // close, reopen) invalidates any in-flight copy/save UI result and busy state.
    previewGenerationRef.current += 1;
    setStatus(null);
    setBusy(false);
  }, [previewKey]);

  const closeWeekly = useCallback(() => {
    previewGenerationRef.current += 1;
    setOpen(false);
    setStatus(null);
    setBusy(false);
  }, []);

  const openWeekly = () => {
    previewGenerationRef.current += 1;
    setStatus(null);
    setBusy(false);
    setOpenedAt(Date.now());
    setOpenedSeq((value) => value + 1);
    setOpen(true);
  };

  useEffect(() => {
    if (!open) return;
    const previousFocus = document.activeElement as HTMLElement | null;
    closeRef.current?.focus();
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.preventDefault();
        closeWeekly();
        return;
      }
      if (event.key !== "Tab") return;
      const dialog = dialogRef.current;
      if (!dialog) return;
      const focusable = Array.from(
        dialog.querySelectorAll<HTMLElement>(
          'button:not([disabled]), [href], input, select, textarea, [tabindex]:not([tabindex="-1"])'
        )
      ).filter((el) => el.getClientRects().length > 0);
      if (focusable.length === 0) return;
      const first = focusable[0];
      const last = focusable[focusable.length - 1];
      if (!dialog.contains(document.activeElement)) {
        event.preventDefault();
        first.focus();
      } else if (event.shiftKey && document.activeElement === first) {
        event.preventDefault();
        last.focus();
      } else if (!event.shiftKey && document.activeElement === last) {
        event.preventDefault();
        first.focus();
      }
    };
    window.addEventListener("keydown", onKey);
    return () => {
      window.removeEventListener("keydown", onKey);
      previousFocus?.focus?.();
    };
  }, [open, closeWeekly]);

  const keyMatches = weeklyState?.key === weeklyKey;
  const waiting = !ready;
  const failed =
    open &&
    period !== null &&
    hasLocalSources &&
    !waiting &&
    keyMatches &&
    weeklyState?.error === true;
  const showLoading =
    open &&
    period !== null &&
    (waiting ||
      (hasLocalSources &&
        (!keyMatches || weeklyState?.loading === true)));
  const reportReady =
    open &&
    period !== null &&
    !waiting &&
    !failed &&
    (!hasLocalSources ||
      (keyMatches && weeklyState?.loading === false));
  const reportData =
    reportReady && hasLocalSources && keyMatches ? weeklyState?.data ?? null : null;

  const markdown = useMemo(() => {
    if (!reportReady || !period) return null;
    return buildWeeklyReportMarkdown({
      period,
      data: reportData,
      agentVisibility,
      agentScope,
      currency,
      locale,
      t,
    });
  }, [
    reportReady,
    period,
    reportData,
    agentVisibility,
    agentScope,
    currency,
    locale,
    t,
  ]);

  const handleCopy = async () => {
    if (!markdown || busy) return;
    const generation = previewGenerationRef.current;
    const key = previewKey;
    setBusy(true);
    setStatus(null);
    const ok = await copyWeeklyReportMarkdown(markdown, (text) => writeText(text));
    if (
      !weeklyReportActionIsCurrent(
        generation,
        previewGenerationRef.current,
        key,
        previewKeyRef.current
      )
    ) {
      return;
    }
    setBusy(false);
    setStatus(ok ? "copied" : "copyError");
  };

  const handleSave = async () => {
    if (!markdown || !period || busy) return;
    const generation = previewGenerationRef.current;
    const key = previewKey;
    setBusy(true);
    setStatus(null);
    const savedAtMs = Date.now();
    const ok = await saveWeeklyReportMarkdown(
      markdown,
      period,
      savedAtMs,
      (content, filename) => saveReport(content, filename)
    );
    if (
      !weeklyReportActionIsCurrent(
        generation,
        previewGenerationRef.current,
        key,
        previewKeyRef.current
      )
    ) {
      return;
    }
    setBusy(false);
    setStatus(ok ? "saved" : "saveError");
  };

  const statusText =
    status === "copied"
      ? t("report.weekly.copied")
      : status === "copyError"
        ? t("report.weekly.copyError")
        : status === "saved"
          ? t("report.weekly.saved")
          : status === "saveError"
            ? t("report.weekly.saveError")
            : "";

  return (
    <>
      <button
        ref={entryRef}
        type="button"
        className="weekly-report-entry"
        onClick={openWeekly}
        title={t("report.weekly.openHint")}
        aria-label={t("report.weekly.openHint")}
        aria-haspopup="dialog"
        aria-expanded={open}
      >
        <svg
          viewBox="0 0 24 24"
          fill="none"
          stroke="currentColor"
          strokeWidth="1.8"
          strokeLinecap="round"
          strokeLinejoin="round"
          className="weekly-report-entry__icon"
          aria-hidden
        >
          <path d="M7 3.5h7l4 4v13H7z" />
          <path d="M14 3.5v4h4M9.5 12h5M9.5 15h5" />
        </svg>
        <span>{t("report.weekly.entry")}</span>
      </button>

      {open &&
        typeof document !== "undefined" &&
        createPortal(
          <WeeklyReportPreviewDialog
            period={period}
            scope={scope}
            markdown={markdown}
            waiting={waiting}
            loading={showLoading}
            failed={failed || !period}
            statusText={statusText}
            actionsDisabled={!markdown || busy}
            onCopy={handleCopy}
            onSave={handleSave}
            onClose={closeWeekly}
            dialogRef={dialogRef}
            closeRef={closeRef}
          />,
          document.body
        )}
    </>
  );
}
