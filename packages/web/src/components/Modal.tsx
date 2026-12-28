import { type ReactNode, useEffect, useRef } from "react";
import { Icon } from "./Icon.tsx";

const FOCUSABLE = "button:not(:disabled), input:not(:disabled), select, textarea, a[href], summary, [tabindex='0']";

/** Tab goes round within the dialog. */
function keepInside(e: KeyboardEvent, box: HTMLElement | null) {
  const all = [...(box?.querySelectorAll<HTMLElement>(FOCUSABLE) ?? [])];
  const first = all[0];
  const last = all.at(-1);
  if (!first || !last) return;
  const inside = box?.contains(document.activeElement);
  if (e.shiftKey ? inside && document.activeElement !== first : inside && document.activeElement !== last) return;
  e.preventDefault();
  (e.shiftKey ? last : first).focus();
}

/** A dialog over the page. Escape or a click outside it closes it; focus moves into it, stays there, and goes back. */
export function Modal({
  title,
  children,
  onClose,
  size = "default",
  wide = false,
}: {
  title: string;
  children: ReactNode;
  onClose: () => void;
  size?: "default" | "medium" | "wide";
  /** Most of the window wide, for pictures. */
  wide?: boolean;
}) {
  const box = useRef<HTMLDivElement>(null);
  const resolvedSize = wide ? "wide" : size;
  // Kept aside, so a new function from the parent doesn't move the focus back to the first field.
  const close = useRef(onClose);
  close.current = onClose;
  useEffect(() => {
    const before = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    box.current?.querySelector<HTMLElement>("input, select, textarea, button.primary, button:not(.modal-close)")?.focus();
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") close.current();
      else if (e.key === "Tab") keepInside(e, box.current);
    };
    const onPointer = (e: MouseEvent) => {
      if (box.current && e.target instanceof Node && !box.current.contains(e.target)) close.current();
    };
    window.addEventListener("keydown", onKey);
    window.addEventListener("mousedown", onPointer);
    return () => {
      window.removeEventListener("keydown", onKey);
      window.removeEventListener("mousedown", onPointer);
      if (before?.isConnected) before.focus();
    };
  }, []);
  const cls = resolvedSize === "wide" ? "modal wide" : resolvedSize === "medium" ? "modal medium" : "modal";
  return (
    <div className="modal-back">
      <div className={cls} role="dialog" aria-modal="true" aria-label={title} ref={box}>
        <div className="modal-head">
          <h2>{title}</h2>
          <button type="button" className="icon-btn modal-close" aria-label="Close dialog" onClick={onClose}>
            <Icon name="cross" size={15} />
          </button>
        </div>
        <div className="modal-body">{children}</div>
      </div>
    </div>
  );
}
