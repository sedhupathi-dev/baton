import type { Target } from "@baton/shared";
import type { Page } from "playwright-core";
import { stripPageQuotes } from "../../secrets/mask.ts";

/**
 * What an agent token can't do on a profile that has stored secrets, so it can't work out a value piece by piece.
 * Whole values are masked in every answer; these limits are about parts of one:
 * - guessing it letter by letter, by asking for `input[value^="h"]` or for text containing "password is h";
 * - changing it with keys (Backspace after "show password"), so that what's left no longer matches the mask;
 * - Playwright's errors, which quote the page and cut long texts off in the middle.
 *
 * They hold on every page of the run rather than for the filled field, because sites replace their fields, copy
 * values and show them again on the next page.
 */

/** Refusal due to agent token limits (mapped to HTTP 403 by the server). */
export class ToolForbiddenError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ToolForbiddenError";
  }
}

/** Keys that never change text in a one-line field, copy it or select it. */
const FIELD_KEYS = new Set([
  "Enter",
  "Tab",
  "Shift+Tab",
  "Escape",
  "ArrowUp",
  "ArrowDown",
  "ArrowLeft",
  "ArrowRight",
  "Home",
  "End",
  "PageUp",
  "PageDown",
]);

const FOCUS_CHECK_TIMEOUT_MS = 1_000;

/** The target with whole names only; a CSS selector is refused. */
export function wholeNameTarget(t: Target): Target {
  if (t.selector !== undefined) {
    throw new ToolForbiddenError(
      "This profile has stored secrets, so agent tokens can't use CSS selectors here; use a ref from a snapshot, or a role with its full name.",
    );
  }
  return t.ref !== undefined ? t : { ...t, exact: true };
}

/** What has focus: nothing with text, a one-line field, a text with several lines, or an editor that may use Tab itself. */
type Focus = "none" | "line" | "text" | "rich";

/** Runs inside the page: what kind of editable element has focus. Self-contained, since it is sent as source. */
function focusOf(start: unknown): Focus {
  type El = {
    tagName: string;
    type?: string;
    isContentEditable?: boolean;
    hasAttribute: (name: string) => boolean;
    shadowRoot?: { activeElement: El | null } | null;
    ownerDocument: { designMode?: string };
  };
  let el = start as El | null;
  while (el?.shadowRoot?.activeElement) el = el.shadowRoot.activeElement;
  if (!el) return "none";
  const tag = el.tagName.toLowerCase();
  if (tag === "input") {
    const noText = ["button", "checkbox", "color", "file", "image", "radio", "range", "reset", "submit"];
    return noText.includes(el.type ?? "") ? "none" : "line";
  }
  if (el.isContentEditable || el.ownerDocument.designMode === "on") return "rich";
  if (tag === "textarea") return "text";
  // A closed shadow root looks like none at all, and hides what has focus inside it. These are the elements that can
  // have one; without a tabindex they only get focus through it.
  const canHide = ["article", "aside", "blockquote", "div", "footer", "header", "main", "nav", "p", "section", "span"];
  if (!el.shadowRoot && (tag.includes("-") || canHide.includes(tag) || /^h[1-6]$/.test(tag)))
    return el.hasAttribute("tabindex") ? "line" : "rich";
  return "none";
}

/** Counts a page that doesn't answer as text being edited, so the limit never fails open. */
async function answerOrRich(answer: Promise<Focus>): Promise<Focus> {
  let timer: NodeJS.Timeout | undefined;
  const late = new Promise<Focus>((r) => {
    timer = setTimeout(() => r("rich"), FOCUS_CHECK_TIMEOUT_MS);
  });
  try {
    return await Promise.race([answer.catch((): Focus => "rich"), late]);
  } finally {
    clearTimeout(timer);
  }
}

/** Refuses a key that could change, select or copy part of the text that has focus: `fill` replaces the whole of it instead. */
export async function assertKeyKeepsText(page: Page, key: string): Promise<void> {
  const focus = await Promise.all(
    page.frames().map(async (frame) => {
      const answer = await answerOrRich(frame.evaluate(`(${focusOf.toString()})(document.activeElement)`) as Promise<Focus>);
      return frame.isDetached() ? "none" : answer;
    }),
  );
  // Enter splits a longer text in two, and Tab indents in some editors, so there they count as a change.
  const splits = (focus.includes("text") && key === "Enter") || (focus.includes("rich") && /Enter|Tab/.test(key));
  const allowed = focus.every((f) => f === "none") || (FIELD_KEYS.has(key) && !splits);
  if (allowed) return;
  throw new ToolForbiddenError(
    `This profile has stored secrets, so agent tokens can't press "${key}" in a text field; use fill to replace its text, or click a button to send it.`,
  );
}

/** `stripPageQuotes` for a tool error, with a hint about what the limits change. */
export function withoutPageQuotes(e: unknown): Error {
  const message = stripPageQuotes(e instanceof Error ? e.message : String(e));
  // `exact` is forced on here, which an agent can't know from "Timeout".
  const hint = /Timeout \d+ms exceeded/.test(message.split("\n")[0] ?? "")
    ? "\nThis profile has stored secrets, so names must match in full; a ref from a snapshot always works."
    : "";
  return new Error(message + hint);
}
