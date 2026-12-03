import { useId, useMemo, useRef, useState, type PointerEvent } from "react";
import { ChartHint, type HintRow } from "./overlays";
import type { StockMinute } from "./types";

const WIDTH = 220;
const HEIGHT = 64;
const EMPTY_POINTS: number[] = [];

function timeLabel(value: string | undefined, index: number) {
  const time = value?.match(/^([01]?\d|2[0-3]):?([0-5]\d)$/);
  return time ? `${time[1].padStart(2, "0")}:${time[2]}` : `点位 ${index + 1}`;
}

function signed(value: number) {
  return `${value > 0 ? "+" : ""}${value.toFixed(2)}`;
}

export function StockTrend({ minute, prevClose }: { minute?: StockMinute; prevClose: number }) {
  const id = useId();
  const markerRef = useRef<HTMLSpanElement>(null);
  const [cursor, setCursor] = useState<number | null>(null);
  const points = minute?.points ?? EMPTY_POINTS;
  const graph = useMemo(() => {
    if (points.length === 0) return null;
    const low = Math.min(...points, prevClose > 0 ? prevClose : Infinity);
    const high = Math.max(...points, prevClose > 0 ? prevClose : -Infinity);
    const span = high - low;
    const y = (value: number) => span === 0 ? HEIGHT / 2 : HEIGHT - ((value - low) / span) * (HEIGHT - 4) - 2;
    const coordinates = points.map((value, index) => ({
      x: points.length === 1 ? WIDTH / 2 : WIDTH * index / (points.length - 1),
      y: y(value),
    }));
    const path = coordinates.map(({ x, y: pointY }, index) =>
      `${index === 0 ? "M" : "L"}${x.toFixed(1)},${pointY.toFixed(1)}`,
    ).join(" ");
    return { path, coordinates, baseline: y(prevClose) };
  }, [points, prevClose]);

  if (!graph) return <div className="sparkline-empty" style={{ height: HEIGHT }} />;

  const current = cursor === null ? null : Math.min(cursor, points.length - 1);
  const spot = current === null ? null : graph.coordinates[current];
  const tone = points[points.length - 1] >= prevClose ? "var(--stock-up)" : "var(--stock-down)";
  const rows: HintRow[] = [];
  if (current !== null) {
    const price = points[current];
    rows.push({ label: "价格", value: price.toFixed(2) });
    if (prevClose > 0) {
      const change = price - prevClose;
      const percent = (change / prevClose) * 100;
      rows.push({
        label: "较昨收",
        value: `${signed(change)} · ${signed(percent)}%`,
        color: change >= 0 ? "var(--stock-up)" : "var(--stock-down)",
      });
    }
  }

  function track(event: PointerEvent<HTMLDivElement>) {
    const rect = event.currentTarget.getBoundingClientRect();
    if (rect.width === 0) return;
    const ratio = Math.max(0, Math.min(1, (event.clientX - rect.left) / rect.width));
    setCursor(Math.round(ratio * (points.length - 1)));
  }

  const single = points.length === 1 ? graph.coordinates[0] : null;
  return (
    <div
      className="stock-trend"
      tabIndex={0}
      role="group"
      aria-label="分时走势，按左右方向键查看点位"
      aria-describedby={current === null ? undefined : `${id}-hint`}
      data-island-chart
      data-no-dblclick
      onPointerMove={track}
      onPointerDown={track}
      onPointerLeave={(event) => { if (event.pointerType !== "touch") setCursor(null); }}
      onFocus={(event) => {
        if (event.currentTarget.matches(":focus-visible")) setCursor(points.length - 1);
      }}
      onBlur={() => setCursor(null)}
      onKeyDown={(event) => {
        if (event.key === "Escape") {
          setCursor(null);
          return;
        }
        if (event.key !== "ArrowLeft" && event.key !== "ArrowRight") return;
        event.preventDefault();
        const step = event.key === "ArrowLeft" ? -1 : 1;
        setCursor((index) => Math.max(0, Math.min((index ?? points.length - 1) + step, points.length - 1)));
      }}
    >
      <svg className="sparkline" viewBox={`0 0 ${WIDTH} ${HEIGHT}`} preserveAspectRatio="none" aria-hidden="true">
        <defs>
          <linearGradient id={id} x1="0%" y1="0%" x2="0%" y2="100%">
            <stop offset="0%" stopColor={tone} stopOpacity="0.28" />
            <stop offset="100%" stopColor={tone} stopOpacity="0" />
          </linearGradient>
        </defs>
        {prevClose > 0 && (
          <line x1="0" x2={WIDTH} y1={graph.baseline} y2={graph.baseline}
            stroke="var(--faint)" strokeDasharray="3 4" vectorEffect="non-scaling-stroke" />
        )}
        {!single && <path d={`${graph.path} L${WIDTH},${HEIGHT} L0,${HEIGHT} Z`} fill={`url(#${id})`} />}
        <path d={graph.path} fill="none" stroke={tone} strokeWidth="1.6" vectorEffect="non-scaling-stroke" />
      </svg>
      <span
        ref={markerRef}
        className="stock-trend-marker"
        style={{
          left: `${((spot ?? single)?.x ?? 0) / WIDTH * 100}%`,
          top: `${((spot ?? single)?.y ?? 0) / HEIGHT * 100}%`,
          background: tone,
          visibility: spot || single ? "visible" : "hidden",
        }}
        aria-hidden="true"
      />
      {spot && (
        <span className="stock-trend-guide" style={{ left: `${spot.x / WIDTH * 100}%` }} aria-hidden="true" />
      )}
      {current !== null && markerRef.current && (
        <ChartHint
          anchor={markerRef.current}
          heading={timeLabel(minute?.times?.[current], current)}
          rows={rows}
          id={`${id}-hint`}
          positionKey={`${spot?.x}:${spot?.y}`}
        />
      )}
    </div>
  );
}
