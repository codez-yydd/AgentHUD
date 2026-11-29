import { useEffect, useRef, useState } from "react";
import { useI18n } from "./i18n";
import { dateLocale } from "./i18n/locale";

interface DatePickerProps {
  /** 受控值，"YYYY-MM-DD" */
  value: string;
  onChange: (v: string) => void;
  /** 可选下限 "YYYY-MM-DD" */
  min?: string;
  /** 可选上限 "YYYY-MM-DD" */
  max?: string;
}

// 网格尺寸钉死为常量，避免 Tailwind 任意值宽度 / absolute shrink-to-fit
// 在不同环境下推断不一致，导致日历被父容器掐窄、日期挤成一团。
const GRID_COLS = "repeat(7, 1fr)";
const POPUP_WIDTH = 248;
// 日历自然高度（内边距 20 + 月份行 26 + 星期行 24 + 6 行 × 32 + 余量）；
// 展开后用实际渲染高度校准，这里只做首帧翻转判断。
const POPUP_EST_HEIGHT = 276;

function pad(n: number): string {
  return n < 10 ? "0" + n : String(n);
}

function toYMD(y: number, m: number, d: number): string {
  return `${y}-${pad(m + 1)}-${pad(d)}`;
}

function parseYMD(s: string): Date | null {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(s);
  if (!m) return null;
  return new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]));
}

/** #root 的 --ui-scale 缩放系数：fixed 弹层挂在 #root（transform 祖先）下，
 *  top/left 是相对 #root 的逻辑坐标，而 getBoundingClientRect / innerHeight
 *  是物理坐标，换算时除回 scale（解析失败按 1 处理）。 */
function uiScale(): number {
  try {
    const v = parseFloat(
      getComputedStyle(document.getElementById("root") ?? document.body).getPropertyValue(
        "--ui-scale"
      )
    );
    return Number.isFinite(v) && v > 0 ? v : 1;
  } catch {
    return 1;
  }
}

/**
 * 轻量日期选择器：替代原生 <input type="date">。
 * 原生控件的弹出日历跟随系统 locale（此 WebView 下为英文）且样式不可控，
 * 这里自建以保证文案跟随 UI 语言 + 面板新设计一致的视觉（浮层卡 14px 圆角、
 * 选中 = 强调色实底白字、今天 = 强调色细环，样式见 index.css 的 .p-cal*）。
 * 弹层 fixed 定位（containing block 是 #root），展开时量触发器位置：下方
 * 放不下就翻到上方；260×430 的最小窗口里也保持完整可见。
 */
export function DatePicker({
  value,
  onChange,
  min,
  max,
}: DatePickerProps) {
  const { locale, t } = useI18n();
  // 星期表头：跟随 UI 语言（词典内空格分隔存储）
  const weekHeaders = t("date.weekdays").split(" ");
  const [open, setOpen] = useState(false);
  const [view, setView] = useState(() => {
    const d = parseYMD(value) ?? new Date();
    return { year: d.getFullYear(), month: d.getMonth() };
  });
  // 弹层定位（逻辑坐标，相对 #root）：top 可能因下方空间不足翻到触发器上方
  const [popupTop, setPopupTop] = useState<number>(0);
  const rootRef = useRef<HTMLDivElement>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const popupRef = useRef<HTMLDivElement>(null);

  // 展开时：点击外部 / Esc 关闭
  useEffect(() => {
    if (!open) return;
    function onDown(e: MouseEvent) {
      if (rootRef.current && !rootRef.current.contains(e.target as Node)) {
        setOpen(false);
      }
    }
    function onKey(e: KeyboardEvent) {
      if (e.key === "Escape") setOpen(false);
    }
    document.addEventListener("mousedown", onDown);
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("mousedown", onDown);
      document.removeEventListener("keydown", onKey);
    };
  }, [open]);

  function toggle() {
    setOpen((prev) => {
      const next = !prev;
      // 每次展开都把视图定位回当前选中值所在月份
      if (next) {
        const d = parseYMD(value);
        if (d) setView({ year: d.getFullYear(), month: d.getMonth() });
        placePopup(POPUP_EST_HEIGHT);
      }
      return next;
    });
  }

  /** 按给定弹层高度算 top（逻辑坐标）：默认贴触发器下方 4px；放不下且上方
   *  更宽裕时翻到上方；仍越界（极矮窗口）则夹在窗口内。 */
  function placePopup(estHeight: number) {
    const trigger = triggerRef.current;
    if (!trigger) return;
    const scale = uiScale();
    const vh = window.innerHeight / scale;
    const triggerBottom = trigger.getBoundingClientRect().bottom / scale;
    const triggerTop = trigger.getBoundingClientRect().top / scale;
    let top = triggerBottom + 4;
    if (top + estHeight > vh - 6 && triggerTop - estHeight - 4 > 0) {
      top = Math.max(6, triggerTop - estHeight - 4);
    }
    setPopupTop(Math.min(top, Math.max(6, vh - estHeight - 6)));
  }

  // 首帧后用实际渲染高度校准一次位置（估计值与真实值有出入时纠正翻转方向）
  useEffect(() => {
    if (!open) return;
    const popup = popupRef.current;
    if (!popup) return;
    const scale = uiScale();
    const realHeight = popup.getBoundingClientRect().height / scale;
    if (Math.abs(realHeight - POPUP_EST_HEIGHT) > 4) placePopup(realHeight);
  }, [open]);

  function shiftMonth(delta: number) {
    setView(({ year, month }) => {
      const m = month + delta;
      if (m < 0) return { year: year - 1, month: 11 };
      if (m > 11) return { year: year + 1, month: 0 };
      return { year, month: m };
    });
  }

  function pick(ymd: string) {
    onChange(ymd);
    setOpen(false);
  }

  // 今天（本地时区），仅用于高亮显示
  const now = new Date();
  const todayStr = toYMD(now.getFullYear(), now.getMonth(), now.getDate());

  // 6 行 × 7 列网格，从当月首日所在周的周日开始
  const firstDay = new Date(view.year, view.month, 1);
  const startOffset = firstDay.getDay(); // 0 = 周日
  const gridStart = new Date(view.year, view.month, 1 - startOffset);
  const cells: { ymd: string; day: number; inMonth: boolean }[] = [];
  for (let i = 0; i < 42; i++) {
    const cur = new Date(gridStart);
    cur.setDate(gridStart.getDate() + i);
    cells.push({
      ymd: toYMD(cur.getFullYear(), cur.getMonth(), cur.getDate()),
      day: cur.getDate(),
      inMonth: cur.getMonth() === view.month,
    });
  }

  return (
    <div ref={rootRef} className="relative">
      <button
        ref={triggerRef}
        type="button"
        onClick={toggle}
        aria-expanded={open}
        className={`p-cal__trigger num${open ? " is-open" : ""}`}
      >
        <svg
          width="12"
          height="12"
          viewBox="0 0 24 24"
          fill="none"
          stroke="currentColor"
          strokeWidth="1.6"
          strokeLinecap="round"
          strokeLinejoin="round"
          aria-hidden
        >
          <rect x="3" y="4" width="18" height="17" rx="2" />
          <path d="M3 9h18M8 2v4M16 2v4" />
        </svg>
        {value}
      </button>
      {open && (
        <div
          ref={popupRef}
          style={{
            position: "fixed",
            left: "50%",
            top: popupTop,
            transform: "translateX(-50%)",
            width: POPUP_WIDTH,
          }}
          className="p-cal__pop"
        >
          {/* 月份切换 */}
          <div className="p-cal__head">
            <button
              type="button"
              onClick={() => shiftMonth(-1)}
              className="p-cal__nav"
              aria-label={t("date.prevMonth")}
            >
              <svg
                width="13"
                height="13"
                viewBox="0 0 24 24"
                fill="none"
                stroke="currentColor"
                strokeWidth="2.2"
                strokeLinecap="round"
                strokeLinejoin="round"
              >
                <polyline points="15 18 9 12 15 6" />
              </svg>
            </button>
            <span className="p-cal__month num">
              {new Intl.DateTimeFormat(dateLocale(locale), {
                year: "numeric",
                month: "long",
              }).format(new Date(view.year, view.month, 1))}
            </span>
            <button
              type="button"
              onClick={() => shiftMonth(1)}
              className="p-cal__nav"
              aria-label={t("date.nextMonth")}
            >
              <svg
                width="13"
                height="13"
                viewBox="0 0 24 24"
                fill="none"
                stroke="currentColor"
                strokeWidth="2.2"
                strokeLinecap="round"
                strokeLinejoin="round"
              >
                <polyline points="9 18 15 12 9 6" />
              </svg>
            </button>
          </div>
          {/* 星期表头 */}
          <div className="p-cal__weeks" style={{ gridTemplateColumns: GRID_COLS }}>
            {weekHeaders.map((w) => (
              <div key={w} className="p-cal__week">
                {w}
              </div>
            ))}
          </div>
          {/* 日期网格 */}
          <div className="p-cal__grid" style={{ gridTemplateColumns: GRID_COLS }}>
            {cells.map((c) => {
              const disabled =
                (min !== undefined && c.ymd < min) ||
                (max !== undefined && c.ymd > max);
              const selected = c.ymd === value;
              const isToday = c.ymd === todayStr;
              return (
                <div key={c.ymd} className="p-cal__cell">
                  <button
                    type="button"
                    disabled={disabled}
                    onClick={() => pick(c.ymd)}
                    className={`p-cal__day num${selected ? " is-selected" : ""}${
                      isToday ? " is-today" : ""
                    }${c.inMonth ? "" : " is-out"}`}
                  >
                    {c.day}
                  </button>
                </div>
              );
            })}
          </div>
        </div>
      )}
    </div>
  );
}
