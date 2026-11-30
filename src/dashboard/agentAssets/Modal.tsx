/**
 * 「Agent 与 Skill」页通用弹层容器（供单项预览/上传/导出/下载安装与批量弹层共用）。
 */
import type { ReactNode } from "react";
import { useI18n } from "../../i18n";
import { useEscape } from "./shared";

export function Modal({
  title,
  onClose,
  closeDisabled = false,
  children,
  footer,
}: {
  title: string;
  onClose: () => void;
  /** 批量任务运行中禁用右上角关闭按钮、遮罩点击与 Escape 快捷键。 */
  closeDisabled?: boolean;
  children: ReactNode;
  footer?: ReactNode;
}) {
  const { t } = useI18n();
  useEscape(!closeDisabled, onClose);
  return (
    <div
      className="db-confirm-mask"
      onMouseDown={(event) => {
        if (!closeDisabled && event.target === event.currentTarget) onClose();
      }}
    >
      <div
        className="db-confirm"
        role="dialog"
        aria-modal="true"
        style={{
          width: 760,
          maxWidth: "calc(100vw - 32px)",
          maxHeight: "calc(100vh - 96px)",
          padding: 0,
          display: "flex",
          flexDirection: "column",
        }}
      >
        <header
          className="flex items-center justify-between gap-3 border-b px-4 py-3"
          style={{ borderColor: "var(--db-border)" }}
        >
          <h2
            className="text-[13px] font-semibold"
            style={{ color: "var(--db-text)" }}
          >
            {title}
          </h2>
          <button
            type="button"
            className="db-linkbtn disabled:cursor-default disabled:opacity-40"
            disabled={closeDisabled}
            onClick={() => {
              if (!closeDisabled) onClose();
            }}
            aria-label={t("dashboard.agentAssets.plan.close")}
            title={t("dashboard.agentAssets.plan.close")}
          >
            ✕
          </button>
        </header>
        <div className="min-h-0 flex-1 overflow-y-auto px-4 py-3">
          {children}
        </div>
        {footer && (
          <footer
            className="flex flex-wrap items-center justify-end gap-2 border-t px-4 py-3"
            style={{ borderColor: "var(--db-border)" }}
          >
            {footer}
          </footer>
        )}
      </div>
    </div>
  );
}
