import { useCallback, useEffect, useState, useSyncExternalStore } from "react";

/** The phone layout: a narrow window, or a touch screen that is very low (a phone on its side). */
export const PHONE_QUERY = "(max-width: 768px), ((pointer: coarse) and (max-height: 500px))";
export const SIDEWAYS_QUERY = "(orientation: landscape) and (max-height: 500px)";
export const TOUCH_QUERY = "(pointer: coarse)";
/** The visible part of the window this much smaller than the window means the on-screen keyboard is up. */
const KEYBOARD_PX = 120;

export function useMedia(query: string): boolean {
  // The same function while the query is the same, or React listens anew at every render.
  const subscribe = useCallback(
    (changed: () => void) => {
      const list = window.matchMedia?.(query);
      list?.addEventListener("change", changed);
      return () => list?.removeEventListener("change", changed);
    },
    [query],
  );
  return useSyncExternalStore(subscribe, () => window.matchMedia?.(query).matches ?? false);
}

export type Viewport = { height: number | null; top: number; keyboard: boolean };

export function readViewport(visible: { height: number; offsetTop: number } | null | undefined, windowHeight: number): Viewport {
  if (!visible) return { height: null, top: 0, keyboard: false };
  return { height: visible.height, top: visible.offsetTop, keyboard: visible.height < windowHeight - KEYBOARD_PX };
}

/** What of the window can be seen: the on-screen keyboard covers part of it without making it smaller. */
export function useVisualViewport(): Viewport {
  const [viewport, setViewport] = useState(() => readViewport(window.visualViewport, window.innerHeight));
  useEffect(() => {
    const visible = window.visualViewport;
    if (!visible) return;
    const read = () => setViewport(readViewport(visible, window.innerHeight));
    read();
    visible.addEventListener("resize", read);
    visible.addEventListener("scroll", read);
    return () => {
      visible.removeEventListener("resize", read);
      visible.removeEventListener("scroll", read);
    };
  }, []);
  return viewport;
}
