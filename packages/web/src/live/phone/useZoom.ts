import { type RefObject, useCallback, useEffect, useRef, useState } from "react";
import type { Rect, Size } from "../mapping.ts";
import { centreOn, clampView, FIT, panBy, type View, zoomAt } from "./zoom.ts";

/**
 * The zoom of the picture, applied to the canvas. The canvas's offset box is its fitted place inside the stage (its
 * offset parent); transforms don't change it.
 */
export function useZoom(canvas: RefObject<HTMLCanvasElement | null>) {
  const [view, setView] = useState<View>(FIT);
  // Gestures come faster than renders: the next step builds on this.
  const current = useRef(view);

  const fitted = useCallback((): Rect | null => {
    const c = canvas.current;
    return c ? { left: c.offsetLeft, top: c.offsetTop, width: c.offsetWidth, height: c.offsetHeight } : null;
  }, [canvas]);

  const change = useCallback(
    (next: (view: View, fit: Size) => View) => {
      const fit = fitted();
      if (!fit) return;
      const value = next(current.current, fit);
      const old = current.current;
      if (value.scale === old.scale && value.tx === old.tx && value.ty === old.ty) return;
      current.current = value;
      const c = canvas.current;
      // At once, so that the next touch is measured against what is shown.
      if (c) c.style.transform = value.scale === 1 ? "" : `translate(${value.tx}px, ${value.ty}px) scale(${value.scale})`;
      setView(value);
    },
    [canvas, fitted],
  );

  /** A point on the screen, measured from the fitted picture's top left. */
  const local = useCallback(
    (x: number, y: number) => {
      const c = canvas.current;
      const stage = c?.offsetParent ?? c?.parentElement;
      const box = stage?.getBoundingClientRect();
      const fit = fitted();
      return box && fit ? { x: x - box.left - fit.left, y: y - box.top - fit.top } : { x: 0, y: 0 };
    },
    [canvas, fitted],
  );

  /** The middle of the stage, measured the same way. */
  const middle = useCallback(() => {
    const stage = canvas.current?.parentElement;
    const fit = fitted();
    return stage && fit ? { x: stage.clientWidth / 2 - fit.left, y: stage.clientHeight / 2 - fit.top } : { x: 0, y: 0 };
  }, [canvas, fitted]);

  const zoomTo = useCallback((scale: number) => change((v, fit) => zoomAt(v, scale, middle(), fit)), [change, middle]);
  const zoomStep = useCallback((by: number) => zoomTo(current.current.scale + by), [zoomTo]);
  const pinch = useCallback(
    (factor: number, x: number, y: number, dx: number, dy: number) =>
      change((v, fit) => panBy(zoomAt(v, v.scale * factor, local(x - dx, y - dy), fit), dx, dy, fit)),
    [change, local],
  );
  const pan = useCallback((dx: number, dy: number) => change((v, fit) => panBy(v, dx, dy, fit)), [change]);
  const reset = useCallback(() => change(() => FIT), [change]);
  const show = useCallback((spot: { x: number; y: number }) => change((v, fit) => centreOn(v, spot, middle(), fit)), [change, middle]);

  // The picture's fitted place changes with the window and the bars around it.
  const [size, setSize] = useState("");
  useEffect(() => {
    const stage = canvas.current?.parentElement;
    if (!stage || typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(() => {
      change((v, fit) => clampView(v, fit));
      setSize(`${stage.clientWidth}x${stage.clientHeight}`);
    });
    observer.observe(stage);
    return () => observer.disconnect();
  }, [canvas, change]);

  return { view, current, fitted, zoomTo, zoomStep, pinch, pan, reset, show, size };
}

export type Zoom = ReturnType<typeof useZoom>;
