import { useEffect, useId, useRef, useState, type KeyboardEvent, type ReactNode } from "react";
import { IslandPopup } from "./overlays";
import { Icon, type IconName } from "./ui";

type Option<T> = { value: T; label: string };

export function IslandSelect<T extends string | number>({
  value, options, onChange, ariaLabel, title, disabled = false, icon, onOpen, footer,
}: {
  value: T;
  options: Option<T>[];
  onChange: (value: T) => void;
  ariaLabel: string;
  title?: string;
  disabled?: boolean;
  icon?: IconName;
  onOpen?: () => void;
  footer?: ReactNode;
}) {
  const id = useId();
  const triggerRef = useRef<HTMLButtonElement>(null);
  const listRef = useRef<HTMLDivElement>(null);
  const listboxRef = useRef<HTMLDivElement>(null);
  const [open, setOpen] = useState(false);
  const [cursor, setCursor] = useState(0);
  const selectedIndex = options.findIndex((option) => option.value === value);
  const activeIndex = Math.min(cursor, options.length - 1);

  useEffect(() => {
    if (!open) return;
    const host = triggerRef.current?.closest(".island");
    if (!host) return;
    function closeOutside(event: PointerEvent) {
      if (!(event.target instanceof Node)) return;
      if (!triggerRef.current?.contains(event.target) && !listRef.current?.contains(event.target)) {
        setOpen(false);
      }
    }
    const observer = new MutationObserver(() => {
      if (!host?.classList.contains("open")) setOpen(false);
    });
    observer.observe(host, { attributes: true, attributeFilter: ["class"] });
    document.addEventListener("pointerdown", closeOutside, true);
    listboxRef.current?.focus({ preventScroll: true });
    return () => {
      observer.disconnect();
      document.removeEventListener("pointerdown", closeOutside, true);
    };
  }, [open]);

  useEffect(() => {
    if (disabled) setOpen(false);
  }, [disabled]);

  function close() {
    setOpen(false);
    triggerRef.current?.focus({ preventScroll: true });
  }

  function show() {
    setCursor(Math.max(0, selectedIndex));
    setOpen(true);
    onOpen?.();
  }

  function pick(option: Option<T>) {
    if (option.value !== value) onChange(option.value);
    close();
  }

  function onListKey(event: KeyboardEvent<HTMLDivElement>) {
    const lastIndex = options.length - 1;
    let next = activeIndex;
    switch (event.key) {
      case "Escape":
        event.preventDefault();
        close();
        return;
      case "Tab":
        if (!footer || event.shiftKey || event.target !== listboxRef.current) close();
        return;
      case "ArrowDown":
        next = activeIndex === lastIndex ? 0 : activeIndex + 1;
        break;
      case "ArrowUp":
        next = activeIndex <= 0 ? lastIndex : activeIndex - 1;
        break;
      case "Home":
        next = 0;
        break;
      case "End":
        next = lastIndex;
        break;
      case "Enter":
      case " ":
        if (event.target !== listboxRef.current || !options[activeIndex]) return;
        event.preventDefault();
        pick(options[activeIndex]);
        return;
      default:
        return;
    }
    if (lastIndex < 0 || event.target !== listboxRef.current) return;
    event.preventDefault();
    setCursor(next);
    listRef.current?.querySelector(`[data-option-index="${next}"]`)?.scrollIntoView({ block: "nearest" });
  }

  return (
    <>
      <button
        ref={triggerRef}
        type="button"
        className="island-select"
        aria-label={ariaLabel}
        aria-haspopup="listbox"
        aria-expanded={open}
        aria-controls={open ? id : undefined}
        title={title ?? options[selectedIndex]?.label}
        disabled={disabled || options.length === 0}
        onClick={() => (open ? close() : show())}
        onKeyDown={(event) => {
          if (!open && (event.key === "ArrowDown" || event.key === "ArrowUp")) {
            event.preventDefault();
            show();
          }
        }}
      >
        {icon && <Icon name={icon} size={12} />}
        <span>{options[selectedIndex]?.label ?? "—"}</span>
        <Icon name="chevron" size={11} className="island-select-caret" />
      </button>
      {open && !disabled && triggerRef.current && (
        <IslandPopup anchor={triggerRef.current} kind="menu">
          <div
            className="island-select-menu"
            ref={listRef}
            onKeyDown={onListKey}
            onBlur={(event) => {
              if (!(event.relatedTarget instanceof Node) ||
                  (!event.currentTarget.contains(event.relatedTarget) && event.relatedTarget !== triggerRef.current)) {
                setOpen(false);
              }
            }}
          >
            <div
              ref={listboxRef}
              id={id}
              role="listbox"
              aria-label={ariaLabel}
              aria-activedescendant={activeIndex >= 0 ? `${id}-option-${activeIndex}` : undefined}
              tabIndex={-1}
            >
              {options.map((option, index) => (
                <button
                  type="button"
                  key={option.value}
                  id={`${id}-option-${index}`}
                  role="option"
                  aria-selected={option.value === value}
                  data-option-index={index}
                  data-highlighted={index === activeIndex}
                  className="island-select-option"
                  tabIndex={-1}
                  onPointerEnter={() => setCursor(index)}
                  onClick={() => pick(option)}
                >
                  <span>{option.label}</span>
                  {option.value === value && <Icon name="check" size={12} />}
                </button>
              ))}
            </div>
            {footer}
          </div>
        </IslandPopup>
      )}
    </>
  );
}
