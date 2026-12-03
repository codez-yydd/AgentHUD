import { useEffect, useId, useLayoutEffect, useRef, useState, type ReactNode, type RefObject } from "react";
import { createPortal } from "react-dom";

export function IslandPopup({
  anchor, kind = "tip", children, positionKey,
}: {
  anchor: Element;
  kind?: "tip" | "menu";
  children: ReactNode;
  positionKey?: string | number;
}) {
  // 放在可滚动内容外、圆角主体内，避免遮罩裁掉浮层或让鼠标被判作已经离岛。
  const host = anchor.closest<HTMLElement>(".island");
  const boxRef = useRef<HTMLDivElement>(null);

  useLayoutEffect(() => {
    const box = boxRef.current;
    if (!host || !box) return;
    function position() {
      if (!host || !box) return;
      const body = host.getBoundingClientRect();
      const target = anchor.getBoundingClientRect();
      const left = Math.max(body.left, 0) + 9;
      const right = Math.min(body.right, window.innerWidth) - 9;
      const top = Math.max(body.top, 0) + 9;
      const bottom = Math.min(body.bottom, window.innerHeight) - 9;
      const scrollArea = anchor.closest(".island-content")?.getBoundingClientRect();
      if (!anchor.isConnected || target.width === 0 || target.height === 0 ||
        (scrollArea && (target.bottom <= scrollArea.top || target.top >= scrollArea.bottom)) ||
        right - left < 40 || bottom - top < 24) {
        box.style.visibility = "hidden";
        return;
      }

      const gap = 6;
      const above = Math.max(0, target.top - top - gap);
      const below = Math.max(0, bottom - target.bottom - gap);
      box.style.maxWidth = `${right - left}px`;
      if (kind === "menu") box.style.minWidth = `${Math.min(target.width, right - left)}px`;
      box.style.setProperty("--island-popup-height", `${Math.max(above, below)}px`);
      const width = box.offsetWidth;
      const height = box.offsetHeight;
      const preferAbove = kind === "tip";
      const placeAbove = preferAbove ? height <= above || above > below : height > below && above > below;
      const x = kind === "tip" ? target.left + (target.width - width) / 2 : target.left;
      const y = placeAbove ? target.top - gap - height : target.bottom + gap;
      box.style.left = `${Math.max(left, Math.min(x, right - width)) - body.left}px`;
      box.style.top = `${Math.max(top, Math.min(y, bottom - height)) - body.top}px`;
      box.style.visibility = "visible";
    }
    position();
    const observer = new ResizeObserver(position);
    observer.observe(host);
    observer.observe(box);
    window.addEventListener("resize", position);
    host.addEventListener("scroll", position, true);
    return () => {
      observer.disconnect();
      window.removeEventListener("resize", position);
      host.removeEventListener("scroll", position, true);
    };
  }, [anchor, host, kind, positionKey]);

  return host && createPortal(
    <div ref={boxRef} className={`island-popover island-popover--${kind}`} data-no-dblclick>
      {children}
    </div>,
    host,
  );
}

export type HintRow = { label: string; value: string; color?: string };

export function ChartHint({
  anchor, heading, rows, id, positionKey,
}: { anchor: Element; heading: string; rows: HintRow[]; id?: string; positionKey?: string | number }) {
  return (
    <IslandPopup anchor={anchor} positionKey={positionKey}>
      <div className="island-chart-hint" role="tooltip" id={id}>
        <strong>{heading}</strong>
        <dl>
          {rows.map(({ label, value, color }) => (
            <div key={label}>
              <dt>{color && <i style={{ background: color }} />}{label}</dt>
              <dd>{value}</dd>
            </div>
          ))}
        </dl>
      </div>
    </IslandPopup>
  );
}

/** 统一接管岛内原本通过 title 展示的提示，包括共享请求日志表里的单元格。 */
export function IslandHoverHints({ rootRef, enabled }: {
  rootRef: RefObject<HTMLDivElement | null>;
  enabled: boolean;
}) {
  const id = useId();
  const [hint, setHint] = useState<{ anchor: Element; text: string } | null>(null);
  useEffect(() => {
    const root = rootRef.current;
    if (!root || !enabled) return;
    let anchor: Element | null = null;
    let originalTitle = "";
    let describedBy: string | null = null;
    let labelAdded = false;
    let titleObserver: MutationObserver | undefined;
    let timer: number | undefined;
    function clear() {
      window.clearTimeout(timer);
      titleObserver?.disconnect();
      if (anchor) {
        if (anchor.getAttribute("title") === "") anchor.setAttribute("title", originalTitle);
        if (labelAdded && anchor.getAttribute("aria-label") === originalTitle) anchor.removeAttribute("aria-label");
        if (anchor.getAttribute("aria-describedby") === (describedBy ? `${describedBy} ${id}` : id)) {
          if (describedBy) anchor.setAttribute("aria-describedby", describedBy);
          else anchor.removeAttribute("aria-describedby");
        }
      }
      anchor = null;
      setHint(null);
    }
    function show(target: EventTarget | null, immediate: boolean) {
      if (!(target instanceof Element)) return;
      const next = target.closest("[title], [data-island-chart]");
      if (next === anchor) return;
      clear();
      if (!next || !root?.contains(next) || !next.closest(".island-panel") ||
        next.closest("[data-island-chart], .island-popover--menu") ||
        root.querySelector(".island-popover--menu")) return;
      const title = next.getAttribute("title");
      if (!title?.trim()) return;
      anchor = next;
      originalTitle = title;
      describedBy = next.getAttribute("aria-describedby");
      labelAdded = next.matches("button, a, [role='button']") && !next.textContent?.trim() &&
        !next.hasAttribute("aria-label") && !next.hasAttribute("aria-labelledby");
      if (labelAdded) next.setAttribute("aria-label", title);
      next.setAttribute("title", "");
      const reveal = () => {
        if (anchor !== next || !next.isConnected) return;
        next.setAttribute("aria-describedby", describedBy ? `${describedBy} ${id}` : id);
        setHint({ anchor: next, text: originalTitle });
      };
      titleObserver = new MutationObserver(() => {
        const updated = next.getAttribute("title");
        if (updated === null) {
          clear();
        } else if (updated) {
          if (labelAdded && next.getAttribute("aria-label") === originalTitle) next.setAttribute("aria-label", updated);
          originalTitle = updated;
          next.setAttribute("title", "");
          setHint((current) => current?.anchor === next ? { anchor: next, text: updated } : current);
        }
      });
      titleObserver.observe(next, { attributes: true, attributeFilter: ["title"] });
      if (immediate) reveal();
      else timer = window.setTimeout(reveal, 320);
    }
    function onPointerOver(event: PointerEvent) {
      if (event.pointerType !== "touch") show(event.target, false);
    }
    function onPointerOut(event: PointerEvent) {
      if (anchor && event.relatedTarget instanceof Node && anchor.contains(event.relatedTarget)) return;
      if (anchor && event.target instanceof Node && anchor.contains(event.target)) clear();
    }
    function onFocus(event: FocusEvent) {
      if (event.target instanceof Element && event.target.matches(":focus-visible")) show(event.target, true);
    }
    function onBlur(event: FocusEvent) {
      if (event.target === anchor) clear();
    }
    function onKey(event: KeyboardEvent) {
      if (event.key === "Escape") clear();
    }
    root.addEventListener("pointerover", onPointerOver);
    root.addEventListener("pointerout", onPointerOut);
    root.addEventListener("focusin", onFocus);
    root.addEventListener("focusout", onBlur);
    root.addEventListener("pointerdown", clear, true);
    root.addEventListener("scroll", clear, true);
    root.addEventListener("keydown", onKey);
    return () => {
      clear();
      root.removeEventListener("pointerover", onPointerOver);
      root.removeEventListener("pointerout", onPointerOut);
      root.removeEventListener("focusin", onFocus);
      root.removeEventListener("focusout", onBlur);
      root.removeEventListener("pointerdown", clear, true);
      root.removeEventListener("scroll", clear, true);
      root.removeEventListener("keydown", onKey);
    };
  }, [enabled, id, rootRef]);
  return enabled && hint && (
    <IslandPopup anchor={hint.anchor}>
      <div id={id} className="island-text-hint" role="tooltip">{hint.text}</div>
    </IslandPopup>
  );
}
