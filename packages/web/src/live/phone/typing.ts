import type { ViewerMessage } from "@baton/shared";

/** Text typed in the typing bar, and its special keys, as live-view messages. */

/** The longest line sent key by key; anything else goes as one paste. */
export const MAX_KEYED_CHARS = 64;

function codeOf(key: string): string {
  if (/^[0-9]$/.test(key)) return `Digit${key}`;
  if (/^[a-z]$/i.test(key)) return `Key${key.toUpperCase()}`;
  if (key === " ") return "Space";
  return key.length === 1 ? "" : key;
}

/** One press and release of a key. */
export function keyStroke(key: string): ViewerMessage[] {
  const code = codeOf(key);
  return (["down", "up"] as const).map((event) => ({ type: "key", event, key, code, modifiers: 0 }));
}

/**
 * A short line of plain characters goes as keys, one after another, so a page with one box per digit moves on by
 * itself. Longer text, several lines and other characters go as one paste.
 */
export function textMessages(text: string): ViewerMessage[] {
  if (!text) return [];
  if (text.length <= MAX_KEYED_CHARS && /^[\x20-\x7e]+$/.test(text)) return [...text].flatMap(keyStroke);
  return [{ type: "paste", text }];
}
