import { lazy, Suspense, useEffect, useId, useState, type ComponentProps } from "react";
import type { Currency } from "../types";
import { ModelUsagePage } from "./ModelUsagePage";
import { USAGE_SECTION_LABEL, type ModelUsageRange } from "./types";

const RequestLogsPage = lazy(() => import("./RequestLogsPage"));
const VIEWS = [
  { key: "usage", label: "用量统计" },
  { key: "logs", label: "请求日志" },
] as const;
type UsageView = (typeof VIEWS)[number]["key"];

type Props = Omit<ComponentProps<typeof ModelUsagePage>, "onRefresh"> & {
  active: boolean;
  currency: Currency;
  loadUsage: (range: ModelUsageRange, force?: boolean) => Promise<void>;
};

export function UsageActivityPage({ active, currency, loadUsage, ...usage }: Props) {
  const [view, setView] = useState<UsageView>("usage");
  const [logsOpened, setLogsOpened] = useState(false);
  const id = useId();
  const { range } = usage;

  useEffect(() => {
    if (active && view === "usage") void loadUsage(range);
  }, [active, view, range, loadUsage]);

  function selectView(next: UsageView) {
    setView(next);
    if (next === "logs") setLogsOpened(true);
  }

  return (
    <div className="page usage-activity">
      <div className="tool-switch usage-activity-tabs" role="tablist" aria-label={USAGE_SECTION_LABEL}>
        {VIEWS.map(({ key, label }) => (
          <button
            key={key}
            id={`${id}-${key}-tab`}
            type="button"
            role="tab"
            aria-selected={view === key}
            aria-controls={`${id}-${key}-panel`}
            tabIndex={view === key ? 0 : -1}
            className={view === key ? "active" : ""}
            onClick={() => selectView(key)}
            onKeyDown={(event) => {
              let next: UsageView;
              switch (event.key) {
                case "ArrowLeft":
                case "ArrowRight":
                  next = key === "usage" ? "logs" : "usage";
                  break;
                case "Home":
                  next = "usage";
                  break;
                case "End":
                  next = "logs";
                  break;
                default:
                  return;
              }
              event.preventDefault();
              selectView(next);
              document.getElementById(`${id}-${next}-tab`)?.focus();
            }}
          >
            {label}
          </button>
        ))}
      </div>
      <div
        className="usage-activity-panel"
        id={`${id}-usage-panel`}
        role="tabpanel"
        aria-labelledby={`${id}-usage-tab`}
        hidden={view !== "usage"}
      >
        <ModelUsagePage {...usage} onRefresh={() => void loadUsage(range, true)} />
      </div>
      <div
        className="usage-activity-panel"
        id={`${id}-logs-panel`}
        role="tabpanel"
        aria-labelledby={`${id}-logs-tab`}
        hidden={view !== "logs"}
      >
        {logsOpened && (
          <Suspense fallback={<div className="usage-request-message" role="status">加载中…</div>}>
            <RequestLogsPage active={active && view === "logs"} currency={currency} />
          </Suspense>
        )}
      </div>
    </div>
  );
}
