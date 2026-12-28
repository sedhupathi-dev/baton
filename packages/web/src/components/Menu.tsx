import { type ReactNode, useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";

export type MenuItem = { label: string; danger?: boolean; onSelect: () => void };

/**
 * A button that opens a short list of actions. The list is drawn on the page itself, so tables and the phone's drawer
 * don't cut it off. Arrows move in it; Escape, Tab, a click outside or scrolling close it.
 */
export function Menu({
  label,
  className,
  items,
  children,
}: {
  /** What the button is called, when its content doesn't say. */
  label?: string;
  className: string;
  items: MenuItem[];
  children: ReactNode;
}) {
  const [at, setAt] = useState<{ top?: number; bottom?: number; left?: number; right?: number } | null>(null);
  const button = useRef<HTMLButtonElement>(null);
  const list = useRef<HTMLDivElement>(null);
  const backdrop = useRef<HTMLDivElement>(null);
  const open = at !== null;

  const toggle = () => {
    const box = button.current?.getBoundingClientRect();
    if (open || !box) return setAt(null);
    // Away from the nearest edges.
    const up = box.bottom > window.innerHeight / 2;
    const rightward = box.left < window.innerWidth / 2;
    setAt({
      ...(up ? { bottom: window.innerHeight - box.top + 4 } : { top: box.bottom + 4 }),
      ...(rightward ? { left: box.left } : { right: window.innerWidth - box.right }),
    });
  };
  const close = () => {
    setAt(null);
    button.current?.focus();
  };

  useEffect(() => {
    if (!open) return;
    list.current?.querySelector<HTMLElement>("button")?.focus();
    const away = (e: Event) => {
      // The backdrop closes on its click: going at `mousedown`, it would let the rest of the tap through.
      if (e.target === backdrop.current) return;
      if (e.target instanceof Node && (list.current?.contains(e.target) || button.current?.contains(e.target))) return;
      setAt(null);
    };
    // Only a scroll that moves the button takes it from under the menu: a log following its last line doesn't.
    const where = () => {
      const box = button.current?.getBoundingClientRect();
      return `${box?.top},${box?.left}`;
    };
    const opened = where();
    const scrolled = () => {
      if (where() !== opened) setAt(null);
    };
    window.addEventListener("mousedown", away);
    window.addEventListener("scroll", scrolled, true);
    window.addEventListener("resize", away);
    return () => {
      window.removeEventListener("mousedown", away);
      window.removeEventListener("scroll", scrolled, true);
      window.removeEventListener("resize", away);
    };
  }, [open]);

  const onKeyDown = (e: React.KeyboardEvent) => {
    if (e.key === "Escape" || e.key === "Tab") {
      e.preventDefault();
      e.stopPropagation();
      return close();
    }
    if (e.key !== "ArrowDown" && e.key !== "ArrowUp") return;
    e.preventDefault();
    const all = [...(list.current?.querySelectorAll<HTMLElement>("button") ?? [])];
    const step = e.key === "ArrowDown" ? 1 : -1;
    all[(all.indexOf(document.activeElement as HTMLElement) + step + all.length) % all.length]?.focus();
  };

  return (
    <>
      <button
        ref={button}
        type="button"
        className={className}
        aria-label={label}
        aria-haspopup="menu"
        aria-expanded={open}
        onClick={toggle}
      >
        {children}
      </button>
      {at &&
        createPortal(
          <>
            {/* A finger outside only closes the menu: what is under it, such as the live picture, gets nothing. */}
            {window.matchMedia?.("(pointer: coarse)").matches && (
              <div ref={backdrop} className="menu-backdrop" aria-hidden="true" onClick={close} />
            )}
            <div ref={list} className="menu" role="menu" tabIndex={-1} style={at} onKeyDown={onKeyDown}>
              {items.map((item) => (
                <button
                  key={item.label}
                  type="button"
                  role="menuitem"
                  className={`menu-item${item.danger ? " danger" : ""}`}
                  onClick={() => {
                    close();
                    item.onSelect();
                  }}
                >
                  {item.label}
                </button>
              ))}
            </div>
          </>,
          // In full screen, only what is inside the full-screen element can be seen.
          document.fullscreenElement ?? document.body,
        )}
    </>
  );
}
