import type { Size } from "../mapping.ts";

/**
 * How the picture is zoomed and moved on this device. `scale` 1 is the whole page fitted; `tx`/`ty` move the scaled
 * picture from its fitted place, with its top left corner as the origin. Nothing of this reaches the server.
 */
export type View = { scale: number; tx: number; ty: number };

export const FIT: View = { scale: 1, tx: 0, ty: 0 };
export const MAX_SCALE = 4;
/** What typing zooms to when the whole page is shown. */
export const TYPING_SCALE = 1.8;

const between = (v: number, min: number, max: number) => Math.min(Math.max(v, min), max);

/** The zoomed picture always covers the place the fitted one has. */
export function clampView(view: View, fit: Size): View {
  const scale = between(view.scale, 1, MAX_SCALE);
  if (scale === 1) return FIT;
  return { scale, tx: between(view.tx, fit.width * (1 - scale), 0), ty: between(view.ty, fit.height * (1 - scale), 0) };
}

/** Zooms so that what is at `at` (measured from the fitted picture's top left) stays there. */
export function zoomAt(view: View, scale: number, at: { x: number; y: number }, fit: Size): View {
  const next = between(scale, 1, MAX_SCALE);
  const ratio = next / view.scale;
  return clampView({ scale: next, tx: at.x - (at.x - view.tx) * ratio, ty: at.y - (at.y - view.ty) * ratio }, fit);
}

export const panBy = (view: View, dx: number, dy: number, fit: Size): View =>
  clampView({ scale: view.scale, tx: view.tx + dx, ty: view.ty + dy }, fit);

/**
 * Brings a spot of the page (as fractions of its size) to the middle of what can be seen. `middle` is that middle,
 * measured from the fitted picture's top left.
 */
export function centreOn(view: View, spot: { x: number; y: number }, middle: { x: number; y: number }, fit: Size): View {
  const scale = view.scale === 1 ? TYPING_SCALE : view.scale;
  return clampView({ scale, tx: middle.x - spot.x * fit.width * scale, ty: middle.y - spot.y * fit.height * scale }, fit);
}

export const zoomLabel = (scale: number) => (scale === 1 ? "1×" : `${scale.toFixed(1)}×`);
export const zoomAnnouncement = (scale: number) => (scale === 1 ? "Fit to screen" : `Zoomed to ${Math.round(scale * 100)}%`);

/** Speeds are in pixels per millisecond. */
export const FLING_SPEED = 0.3;
export const STOP_SPEED = 0.05;

/** The speed left after `ms`: 0.92 of it per 16 ms frame, and 0 once it is too slow to see. */
export function decay(v: { x: number; y: number }, ms: number): { x: number; y: number } {
  const keep = 0.92 ** (ms / 16);
  const next = { x: v.x * keep, y: v.y * keep };
  return Math.hypot(next.x, next.y) < STOP_SPEED ? { x: 0, y: 0 } : next;
}
