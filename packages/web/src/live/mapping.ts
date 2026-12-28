/** The canvas is scaled to fit; these turn what the viewer did on it into page coordinates and CDP fields. */

export type Size = { width: number; height: number };
export type Rect = { left: number; top: number; width: number; height: number };

/** Where the fitted picture is shown once zoomed by `scale` around its top left and moved by `tx`, `ty`. */
export function zoomedRect(fit: Rect, view: { scale: number; tx: number; ty: number }): Rect {
  return { left: fit.left + view.tx, top: fit.top + view.ty, width: fit.width * view.scale, height: fit.height * view.scale };
}

/** A point on the displayed canvas → page CSS pixels (the size the server last sent), clamped to the page. */
export function toPage(clientX: number, clientY: number, rect: Rect, screen: Size): { x: number; y: number } {
  const x = ((clientX - rect.left) / rect.width) * screen.width;
  const y = ((clientY - rect.top) / rect.height) * screen.height;
  const clamp = (v: number, max: number) => Math.round(Math.min(Math.max(v, 0), max - 1) * 100) / 100;
  return { x: clamp(x, screen.width), y: clamp(y, screen.height) };
}

/** CDP modifier bits: Alt 1, Ctrl 2, Meta 4, Shift 8. */
export function modifiers(e: { altKey: boolean; ctrlKey: boolean; metaKey: boolean; shiftKey: boolean }): number {
  return (e.altKey ? 1 : 0) | (e.ctrlKey ? 2 : 0) | (e.metaKey ? 4 : 0) | (e.shiftKey ? 8 : 0);
}

/** `MouseEvent.button` → CDP button name. */
export function buttonName(button: number): "left" | "middle" | "right" | "none" {
  return button === 0 ? "left" : button === 1 ? "middle" : button === 2 ? "right" : "none";
}

/** Keys the web page itself keeps (paste goes through the paste event; the rest goes to the browser). */
export function isPasteShortcut(e: { key: string; ctrlKey: boolean; metaKey: boolean }): boolean {
  return (e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "v";
}

/** File → base64 for the file chooser message. */
export async function fileToBase64(file: Blob): Promise<string> {
  const bytes = new Uint8Array(await file.arrayBuffer());
  let binary = "";
  for (let i = 0; i < bytes.length; i += 0x8000) binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(binary);
}
