import type { ViewerMessage } from "@baton/shared";
import { type RefObject, useCallback, useEffect, useRef, useState } from "react";
import { type Size, toPage } from "../mapping.ts";
import { type Action, gesture, LONG_PRESS_MS, NO_GESTURE, type Touch } from "./gestures.ts";
import type { Zoom } from "./useZoom.ts";
import { decay, FLING_SPEED } from "./zoom.ts";

/** What one finger does on a zoomed picture. On the whole page it always scrolls the page. */
export type DragMode = "pan" | "scroll";

/** At most this often, so the browser isn't sent more scrolls than it draws. */
const WHEEL_EVERY_MS = 30;

type Point = { x: number; y: number };

export type TouchContext = {
  canvas: RefObject<HTMLCanvasElement | null>;
  screen: RefObject<Size | null>;
  watching: RefObject<boolean>;
  send: (m: ViewerMessage) => void;
  zoom: Zoom;
  mode: DragMode;
  /** A tap was sent, at this spot of the page. */
  onTap: (page: Point) => void;
};

/** Fingers on the canvas: clicks and scrolls for the browser, zoom and panning for this device. */
export function useTouch(context: TouchContext) {
  const latest = useRef(context);
  latest.current = context;
  const state = useRef(NO_GESTURE);
  const held = useRef<ReturnType<typeof setTimeout> | null>(null);
  const moving = useRef<number | null>(null);
  const wheel = useRef<{ x: number; y: number; dx: number; dy: number; timer: ReturnType<typeof setTimeout> | null } | null>(null);
  const [ripple, setRipple] = useState<{ x: number; y: number; key: number } | null>(null);

  const stopHold = useCallback(() => {
    if (held.current) clearTimeout(held.current);
    held.current = null;
  }, []);
  const stopMoving = useCallback(() => {
    if (moving.current === null) return false;
    cancelAnimationFrame(moving.current);
    moving.current = null;
    return true;
  }, []);
  const dropWheel = useCallback(() => {
    if (wheel.current?.timer) clearTimeout(wheel.current.timer);
    wheel.current = null;
  }, []);

  /** Ends whatever fingers are doing; nothing more is sent for them. */
  const cancel = useCallback(() => {
    state.current = gesture(state.current, { type: "cancel" })[0];
    stopHold();
    stopMoving();
    dropWheel();
  }, [stopHold, stopMoving, dropWheel]);
  useEffect(() => cancel, [cancel]);

  const pagePoint = (p: Point) => {
    const { canvas, screen } = latest.current;
    const c = canvas.current;
    return c && screen.current ? toPage(p.x, p.y, c.getBoundingClientRect(), screen.current) : null;
  };

  const flushWheel = () => {
    const w = wheel.current;
    dropWheel();
    if (w && !latest.current.watching.current && (w.dx || w.dy))
      latest.current.send({ type: "wheel", x: w.x, y: w.y, dx: Math.round(w.dx), dy: Math.round(w.dy), modifiers: 0 });
  };

  /** A finger moved by this much on the screen: scroll the page in the browser, or move the picture. */
  const slide = (dx: number, dy: number, from: Point) => {
    const { zoom, mode, watching, screen } = latest.current;
    const zoomed = zoom.current.current.scale > 1;
    if (zoomed && (mode === "pan" || watching.current)) return zoom.pan(dx, dy);
    if (watching.current) return;
    const at = pagePoint(from);
    const fit = zoom.fitted();
    if (!at || !fit?.width || !screen.current) return;
    const k = screen.current.width / (fit.width * zoom.current.current.scale);
    wheel.current ??= { ...at, dx: 0, dy: 0, timer: null };
    wheel.current.dx -= dx * k;
    wheel.current.dy -= dy * k;
    wheel.current.timer ??= setTimeout(flushWheel, WHEEL_EVERY_MS);
  };

  const fling = (vx: number, vy: number, from: Point) => {
    if (Math.hypot(vx, vy) <= FLING_SPEED || window.matchMedia?.("(prefers-reduced-motion: reduce)").matches) return;
    let speed = { x: vx, y: vy };
    let before = performance.now();
    const frame = (now: number) => {
      const ms = Math.min(Math.max(now - before, 0), 64);
      before = now;
      slide(speed.x * ms, speed.y * ms, from);
      speed = decay(speed, ms);
      moving.current = speed.x || speed.y ? requestAnimationFrame(frame) : null;
    };
    moving.current = requestAnimationFrame(frame);
  };

  const click = (p: Point, button: "left" | "right", clicks: number) => {
    const { send, watching, canvas } = latest.current;
    const at = pagePoint(p);
    if (watching.current || !at) return null;
    // For a keyboard attached to a tablet. It doesn't open the on-screen one, and the typing bar keeps the focus.
    if (!(document.activeElement instanceof HTMLInputElement || document.activeElement instanceof HTMLTextAreaElement))
      canvas.current?.focus({ preventScroll: true });
    send({ type: "mouse", event: "move", ...at, button: "none", clicks: 0, modifiers: 0 });
    send({ type: "mouse", event: "down", ...at, button, clicks, modifiers: 0 });
    send({ type: "mouse", event: "up", ...at, button, clicks, modifiers: 0 });
    setRipple({ ...p, key: performance.now() });
    return at;
  };

  const act = (a: Action) => {
    if (a.type === "tap") {
      const at = click(a, "left", a.clicks);
      if (at) latest.current.onTap(at);
    } else if (a.type === "longPress") {
      if (click(a, "right", 1)) navigator.vibrate?.(15);
    } else if (a.type === "drag") slide(a.dx, a.dy, a.from);
    else if (a.type === "fling") {
      flushWheel();
      fling(a.vx, a.vy, a.from);
    } else if (a.type === "pinch") latest.current.zoom.pinch(a.factor, a.at.x, a.at.y, a.dx, a.dy);
    else latest.current.zoom.reset();
  };

  const feed = (event: Touch) => {
    const [next, actions] = gesture(state.current, event);
    state.current = next;
    if (next.mode !== "press") stopHold();
    for (const a of actions) act(a);
  };

  const on = (type: "down" | "move" | "up") => (e: React.PointerEvent<HTMLCanvasElement>) => {
    if (e.pointerType !== "touch") return;
    const t = performance.now();
    const point = { id: e.pointerId, x: e.clientX, y: e.clientY, t };
    if (type === "down") {
      // Without this a finger that leaves the picture is lost, and the gesture with it.
      e.currentTarget.setPointerCapture?.(e.pointerId);
      const catching = stopMoving();
      feed({ type, ...point, catching });
      stopHold();
      if (state.current.mode === "press") held.current = setTimeout(() => feed({ type: "hold", t: performance.now() }), LONG_PRESS_MS);
    } else feed({ type, ...point });
  };

  // A tap would otherwise also arrive as mouse events (a second click), and would take the focus from the typing bar.
  const { canvas } = context;
  useEffect(() => {
    const c = canvas.current;
    if (!c) return;
    const stop = (e: Event) => {
      if (e.cancelable) e.preventDefault();
    };
    c.addEventListener("touchstart", stop, { passive: false });
    c.addEventListener("touchend", stop, { passive: false });
    return () => {
      c.removeEventListener("touchstart", stop);
      c.removeEventListener("touchend", stop);
    };
  }, [canvas]);

  return {
    handlers: {
      onPointerDown: on("down"),
      onPointerMove: on("move"),
      onPointerUp: on("up"),
      onPointerCancel: (e: React.PointerEvent) => {
        if (e.pointerType === "touch") cancel();
      },
    },
    cancel,
    ripple,
  };
}
