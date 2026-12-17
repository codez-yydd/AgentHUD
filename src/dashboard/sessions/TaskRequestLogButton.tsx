import { useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { getTaskRequestLog } from "../../api";
import { useI18n } from "../../i18n";
import type { Currency, RequestLogRow, TaskRequest } from "../../types";
import { RequestDetailDrawer } from "../logs/RequestDetailDrawer";

type DetailState =
  | { kind: "idle" | "loading" | "missing" | "error" }
  | { kind: "open"; row: RequestLogRow };

export function TaskRequestLogButton({ source, sessionId, request, currency }: {
  source: "codex" | "claude";
  sessionId: string;
  request: TaskRequest;
  currency: Currency;
}) {
  const { t } = useI18n();
  const [state, setState] = useState<DetailState>({ kind: "idle" });
  const trigger = useRef<HTMLButtonElement>(null);
  const { row_key: rowKey, ts } = request;
  const busy = state.kind === "loading" || state.kind === "open";

  useEffect(() => {
    if (state.kind !== "loading") return;
    let cancelled = false;
    getTaskRequestLog(source, rowKey, ts, sessionId)
      .then((row) => {
        if (cancelled) return;
        if (row && row.device == null && row.source === source && row.row_key === rowKey &&
            row.started_at === ts && row.session_id === sessionId) {
          setState({ kind: "open", row });
        } else {
          setState({ kind: "missing" });
        }
      })
      .catch(() => {
        if (!cancelled) setState({ kind: "error" });
      });
    return () => { cancelled = true; };
  }, [state.kind, source, rowKey, ts, sessionId]);

  return (
    <div className="db-task__request-log">
      <button
        type="button"
        className="db-btn"
        ref={trigger}
        aria-haspopup="dialog"
        aria-disabled={busy}
        onClick={() => {
          if (!busy) setState({ kind: "loading" });
        }}
      >
        {t("dashboard.sessions.tasks.openRequestLog")}
      </button>
      {(state.kind === "loading" || state.kind === "missing" || state.kind === "error") && (
        <span role="status" className="db-sessions__detail-sub">
          {t(state.kind === "loading" ? "common.loading"
            : state.kind === "missing" ? "dashboard.sessions.tasks.requestLogMissing"
            : "dashboard.sessions.tasks.requestLogError")}
        </span>
      )}
      {state.kind === "open" && createPortal(
        <RequestDetailDrawer
          row={state.row}
          currency={currency}
          deviceLabel={(deviceId) => deviceId}
          onClose={() => {
            setState({ kind: "idle" });
            trigger.current?.focus({ preventScroll: true });
          }}
        />,
        document.body,
      )}
    </div>
  );
}
