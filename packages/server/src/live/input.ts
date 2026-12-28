import type { ViewerMessage } from "@baton/shared";
import type { Protocol } from "devtools-protocol";

type Mouse = Extract<ViewerMessage, { type: "mouse" }>;
type Wheel = Extract<ViewerMessage, { type: "wheel" }>;
type Key = Extract<ViewerMessage, { type: "key" }>;

const BUTTON_BIT = { none: 0, left: 1, right: 2, middle: 4 } as const;

/** A viewer's mouse event → `Input.dispatchMouseEvent`. Trusted input, as from a real mouse. */
export function mouseParams(m: Mouse, buttonsDown: number): Protocol.Input.DispatchMouseEventRequest {
  return {
    type: m.event === "move" ? "mouseMoved" : m.event === "down" ? "mousePressed" : "mouseReleased",
    x: m.x,
    y: m.y,
    button: m.button,
    buttons: buttonsDown,
    clickCount: m.clicks,
    modifiers: m.modifiers,
  };
}

/** Which buttons are held after this event (the `buttons` bit field Chrome expects). */
export function nextButtons(m: Mouse, before: number): number {
  const bit = BUTTON_BIT[m.button];
  if (m.event === "down") return before | bit;
  if (m.event === "up") return before & ~bit;
  return before;
}

export function wheelParams(w: Wheel): Protocol.Input.DispatchMouseEventRequest {
  return { type: "mouseWheel", x: w.x, y: w.y, deltaX: w.dx, deltaY: w.dy, modifiers: w.modifiers };
}

/** Windows virtual key codes: Chrome needs them for keys to act (Enter submits, Backspace deletes). */
const KEY_CODES: Record<string, number> = {
  Backspace: 8,
  Tab: 9,
  Enter: 13,
  Shift: 16,
  Control: 17,
  Alt: 18,
  Pause: 19,
  CapsLock: 20,
  Escape: 27,
  " ": 32,
  PageUp: 33,
  PageDown: 34,
  End: 35,
  Home: 36,
  ArrowLeft: 37,
  ArrowUp: 38,
  ArrowRight: 39,
  ArrowDown: 40,
  Insert: 45,
  Delete: 46,
  Meta: 91,
  ContextMenu: 93,
  F1: 112,
  F2: 113,
  F3: 114,
  F4: 115,
  F5: 116,
  F6: 117,
  F7: 118,
  F8: 119,
  F9: 120,
  F10: 121,
  F11: 122,
  F12: 123,
  ";": 186,
  "=": 187,
  ",": 188,
  "-": 189,
  ".": 190,
  "/": 191,
  "`": 192,
  "[": 219,
  "\\": 220,
  "]": 221,
  "'": 222,
};

export function keyCode(key: string, code: string): number {
  if (key.length === 1) {
    const upper = key.toUpperCase();
    if (/[A-Z0-9]/.test(upper)) return upper.charCodeAt(0);
  }
  if (KEY_CODES[key] !== undefined) return KEY_CODES[key];
  const digit = code.match(/^Digit(\d)$/)?.[1];
  if (digit) return 48 + Number(digit);
  const letter = code.match(/^Key([A-Z])$/)?.[1];
  if (letter) return letter.charCodeAt(0);
  return 0;
}

/** Modifier bits: Alt 1, Ctrl 2, Meta 4, Shift 8. */
const CTRL_OR_META = 2 | 4;

/**
 * A viewer's key event → `Input.dispatchKeyEvent`. Printable keys carry their text (so they type), unless Ctrl or
 * Meta is held (shortcuts like Ctrl+A).
 */
export function keyParams(k: Key): Protocol.Input.DispatchKeyEventRequest {
  const printable = k.key.length === 1 && (k.modifiers & CTRL_OR_META) === 0;
  const text = printable ? k.key : k.key === "Enter" ? "\r" : undefined;
  return {
    type: k.event === "up" ? "keyUp" : text ? "keyDown" : "rawKeyDown",
    key: k.key,
    code: k.code,
    windowsVirtualKeyCode: keyCode(k.key, k.code),
    modifiers: k.modifiers,
    ...(k.event === "down" && text ? { text, unmodifiedText: text } : {}),
  };
}

/**
 * What the address bar typed means: a full URL as is; a local or LAN host (`localhost:4600`, `192.168.0.20`) gets
 * http://; anything else https://.
 */
export function normalizeUrl(input: string): string {
  const trimmed = input.trim();
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(trimmed) || /^(about|data|chrome|file|view-source):/i.test(trimmed)) return trimmed;
  const host = trimmed.split(/[/:?#]/)[0] ?? "";
  const local = host === "localhost" || /^(127|10|192\.168|172\.(1[6-9]|2\d|3[01]))\.[\d.]+$/.test(host);
  return `${local ? "http" : "https"}://${trimmed}`;
}
