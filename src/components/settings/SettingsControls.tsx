import { useEffect, useId, useRef, useState, type ReactNode } from "react";
import { Check, ChevronDown } from "lucide-react";
import { t } from "../../i18n";
import { createPortal } from "react-dom";

export function PreferenceSelect<T extends string>({
  value,
  options,
  onChange,
  disabled = false,
  label,
}: {
  value: T;
  options: readonly (readonly [T, string])[];
  onChange: (value: T) => void;
  disabled?: boolean;
  label?: string;
}) {
  const [open, setOpen] = useState(false);
  const [active, setActive] = useState(0);
  const [position, setPosition] = useState({
    left: 0,
    top: 0,
    width: 0,
    height: 240,
  });
  const root = useRef<HTMLDivElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const anchor = useRef({ left: 0, top: 0 });
  const list = useRef<HTMLDivElement>(null);
  const id = useId();
  useEffect(() => {
    if (disabled) setOpen(false);
  }, [disabled]);
  const selected = Math.max(
    0,
    options.findIndex(([key]) => key === value),
  );
  const close = () => {
    setOpen(false);
    trigger.current?.focus();
  };
  const show = () => {
    const rect = trigger.current?.getBoundingClientRect();
    if (!rect) return;
    anchor.current = { left: rect.left, top: rect.top };
    const below = innerHeight - rect.bottom - 12;
    const above = rect.top - 12;
    const height = Math.min(240, Math.max(below, above));
    const upwards = below < 160 && above > below;
    setPosition({
      left: Math.max(8, rect.right - Math.min(320, Math.max(200, rect.width))),
      top: upwards
        ? Math.max(8, rect.top - Math.min(height, options.length * 36 + 8) - 4)
        : rect.bottom + 4,
      width: Math.min(320, Math.max(200, rect.width)),
      height,
    });
    setActive(selected);
    setOpen(true);
  };
  useEffect(() => {
    if (!open) return;
    list.current?.focus({ preventScroll: true });
    const outside = (event: PointerEvent) => {
      if (
        event.target instanceof Node &&
        !root.current?.contains(event.target) &&
        !list.current?.contains(event.target)
      )
        setOpen(false);
    };
    const dismiss = () => setOpen(false);
    const scroll = (event: Event) => {
      if (
        !(event.target instanceof Node) ||
        list.current?.contains(event.target)
      )
        return;
      const rect = trigger.current?.getBoundingClientRect();
      // A pending scroll event may arrive after opening at the new position.
      if (
        rect &&
        rect.left === anchor.current.left &&
        rect.top === anchor.current.top
      )
        return;
      dismiss();
    };
    document.addEventListener("scroll", scroll, true);
    document.addEventListener("pointerdown", outside);
    window.addEventListener("resize", dismiss);
    return () => {
      document.removeEventListener("pointerdown", outside);
      window.removeEventListener("resize", dismiss);
      document.removeEventListener("scroll", scroll, true);
    };
  }, [open]);
  useEffect(() => {
    const menu = list.current;
    const option = document.getElementById(id + "-" + active);
    if (!open || !menu || !option) return;
    // Scroll only the menu: scrolling the enclosing dialog dismisses it.
    const top = option.offsetTop;
    const bottom = top + option.offsetHeight;
    if (top < menu.scrollTop) menu.scrollTop = top;
    else if (bottom > menu.scrollTop + menu.clientHeight)
      menu.scrollTop = bottom - menu.clientHeight;
  }, [active, open, id]);
  return (
    <div className="settings-select" ref={root}>
      <button
        ref={trigger}
        type="button"
        className="settings-select-trigger"
        disabled={disabled}
        aria-label={label ? t(label) : undefined}
        aria-haspopup="listbox"
        aria-expanded={open}
        aria-controls={open ? id : undefined}
        onClick={() => (open ? close() : show())}
        onKeyDown={(event) => {
          if (event.key === "ArrowDown" || event.key === "ArrowUp") {
            event.preventDefault();
            show();
          }
        }}
      >
        <span>{t(options[selected]?.[1] ?? value)}</span>
        <ChevronDown size={15} />
      </button>
      {open &&
        root.current &&
        createPortal(
          <div
            ref={list}
            id={id}
            role="listbox"
            aria-label={t(options[selected]?.[1] ?? value)}
            onClick={(event) => event.preventDefault()}
            tabIndex={-1}
            className="settings-select-list"
            aria-activedescendant={id + "-" + active}
            style={{
              left: position.left,
              top: position.top,
              width: position.width,
              maxHeight: position.height,
            }}
            onKeyDown={(event) => {
              event.stopPropagation();
              if (event.key === "Tab") {
                setOpen(false);
                trigger.current?.focus();
                return;
              }
              if (event.key === "Escape") {
                event.preventDefault();
                close();
                return;
              }
              if (event.key === "Enter" || event.key === " ") {
                event.preventDefault();
                onChange(options[active][0]);
                close();
                return;
              }
              if (["ArrowDown", "ArrowUp", "Home", "End"].includes(event.key)) {
                event.preventDefault();
                setActive((current) =>
                  event.key === "Home"
                    ? 0
                    : event.key === "End"
                      ? options.length - 1
                      : (current +
                          (event.key === "ArrowDown" ? 1 : -1) +
                          options.length) %
                        options.length,
                );
              }
            }}
          >
            {options.map(([key, label], index) => (
              <button
                id={id + "-" + index}
                key={key}
                type="button"
                role="option"
                tabIndex={-1}
                aria-selected={key === value}
                data-active={active === index}
                onPointerMove={() => setActive(index)}
                onClick={() => {
                  onChange(key);
                  close();
                }}
              >
                <span>{t(label)}</span>
                {key === value && <Check size={14} />}
              </button>
            ))}
          </div>,
          root.current.closest("dialog") ?? document.body,
        )}
    </div>
  );
}

export function Row({
  as: Container = "label",
  label,
  description,
  children,
}: {
  as?: "label" | "div";
  label: string;
  description: string;
  children: ReactNode;
}) {
  return (
    <Container className="settings-row">
      <span>
        <span className="settings-label">{t(label)}</span>
        <span className="settings-description">{t(description)}</span>
      </span>
      {children}
    </Container>
  );
}
