import { type ReactNode, useCallback, useEffect, useId, useRef, useState } from "react";

/** How long the tip stays after the pointer leaves, so it can cross the gap into the tip. */
const CLOSE_DELAY_MS = 150;

/**
 * A short label that shows more on hover, keyboard focus or a click (for touch). Unlike a `title`, the tip is styled,
 * shows at once, and its text can be selected and copied: it stays open while the pointer is over it, and a click
 * pins it until a click elsewhere or Esc.
 */
export function Tooltip({ label, children }: { label: ReactNode; children: ReactNode }) {
  const id = useId();
  const root = useRef<HTMLSpanElement>(null);
  const timer = useRef<ReturnType<typeof setTimeout>>(undefined);
  const [hovered, setHovered] = useState(false);
  const [focused, setFocused] = useState(false);
  const [pinned, setPinned] = useState(false);
  const open = hovered || focused || pinned;

  const enter = () => {
    clearTimeout(timer.current);
    setHovered(true);
  };
  const leave = () => {
    clearTimeout(timer.current);
    timer.current = setTimeout(() => setHovered(false), CLOSE_DELAY_MS);
  };
  const close = useCallback(() => {
    clearTimeout(timer.current);
    setHovered(false);
    setFocused(false);
    setPinned(false);
  }, []);
  useEffect(() => () => clearTimeout(timer.current), []);

  // While open: Esc closes it, and a click outside unpins it.
  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") close();
    };
    const onDown = (e: PointerEvent) => {
      if (!root.current?.contains(e.target as Node)) close();
    };
    document.addEventListener("keydown", onKey);
    document.addEventListener("pointerdown", onDown);
    return () => {
      document.removeEventListener("keydown", onKey);
      document.removeEventListener("pointerdown", onDown);
    };
  }, [open, close]);

  return (
    <span ref={root} className="tip" onPointerEnter={enter} onPointerLeave={leave}>
      <button
        type="button"
        className="tip-trigger"
        aria-describedby={id}
        onFocus={() => setFocused(true)}
        onBlur={(e) => {
          if (!root.current?.contains(e.relatedTarget as Node | null)) setFocused(false);
        }}
        onClick={() => setPinned(true)}
      >
        {label}
      </button>
      <span id={id} role="tooltip" className="tip-body" hidden={!open}>
        <span className="tip-box">{children}</span>
      </span>
    </span>
  );
}
