import { MAX_LIVE_SELECTION_CHARS } from "@baton/shared";
import type { CdpConnection } from "./cdp.ts";

const READ_SELECTION = `(() => {
  const limit = ${MAX_LIVE_SELECTION_CHARS};
  const getSelection = Document.prototype.getSelection;
  const visited = new Set();
  function selected(win) {
    try {
      const doc = win.document;
      if (visited.has(doc)) return { text: "", blocked: false };
      visited.add(doc);
      let active = doc.activeElement;
      while (active?.shadowRoot?.activeElement) active = active.shadowRoot.activeElement;
      if (active instanceof win.HTMLInputElement && active.type === "password") return { text: "", blocked: true };
      if (active instanceof win.HTMLIFrameElement) {
        try {
          const focusedFrame = active.contentWindow;
          if (focusedFrame) {
            void focusedFrame.document;
            const nested = selected(focusedFrame);
            if (nested.blocked || nested.text) return nested;
          }
        } catch {
          return { text: "", blocked: true };
        }
      }
      if (active instanceof win.HTMLInputElement || active instanceof win.HTMLTextAreaElement) {
        const start = active.selectionStart;
        const end = active.selectionEnd;
        if (typeof start === "number" && typeof end === "number" && end > start) {
          return { text: active.value.slice(start, end), blocked: false };
        }
      }
      const selection = getSelection.call(doc);
      const text = selection ? selection.toString() : "";
      if (text) return { text, blocked: false };
      for (const frame of doc.querySelectorAll("iframe")) {
        if (frame === active) continue;
        try {
          const nested = frame.contentWindow && selected(frame.contentWindow);
          if (nested && (nested.blocked || nested.text)) return nested;
        } catch {}
      }
      return { text: "", blocked: false };
    } catch {
      return { text: "", blocked: false };
    }
  }
  const result = selected(window);
  const truncated = result.text.length > limit;
  return { text: result.text.slice(0, limit), truncated };
})()`;

const READ_FOCUSED_NODE = `(() => {
  let win = window;
  for (;;) {
    let active = win.document.activeElement;
    while (active?.shadowRoot?.activeElement) active = active.shadowRoot.activeElement;
    if (!(active instanceof win.HTMLIFrameElement)) return active;
    try {
      const nested = active.contentWindow;
      if (!nested) return active;
      void nested.document;
      win = nested;
    } catch {
      return active;
    }
  }
})()`;

export type Selection = { text: string; truncated: boolean };

/** Reads selected text in an isolated world, returning at most the shared selection limit. */
export async function readSelection(cdp: CdpConnection, sessionId: string): Promise<Selection> {
  const { frameTree } = await cdp.send("Page.getFrameTree", undefined, sessionId);
  const { executionContextId } = await cdp.send(
    "Page.createIsolatedWorld",
    { frameId: frameTree.frame.id, worldName: "baton-live-selection" },
    sessionId,
  );
  const { result, exceptionDetails } = await cdp.send(
    "Runtime.evaluate",
    { expression: READ_SELECTION, contextId: executionContextId, returnByValue: true, timeout: 1000 },
    sessionId,
  );
  if (exceptionDetails) throw new Error("the selection reader failed");
  const value = result.value;
  if (
    typeof value !== "object" ||
    value === null ||
    !("text" in value) ||
    typeof value.text !== "string" ||
    !("truncated" in value) ||
    typeof value.truncated !== "boolean" ||
    value.text.length > MAX_LIVE_SELECTION_CHARS
  ) {
    throw new Error("the selection reader returned an invalid result");
  }
  const { result: focused, exceptionDetails: focusException } = await cdp.send(
    "Runtime.evaluate",
    { expression: READ_FOCUSED_NODE, contextId: executionContextId, returnByValue: false, timeout: 1000 },
    sessionId,
  );
  if (focusException) throw new Error("the focus reader failed");
  if (focused.objectId) {
    try {
      const { node } = await cdp.send("DOM.describeNode", { objectId: focused.objectId, depth: 1, pierce: true }, sessionId);
      if (node.shadowRoots?.some((root) => root.shadowRootType === "closed")) return { text: "", truncated: false };
    } finally {
      await cdp.send("Runtime.releaseObject", { objectId: focused.objectId }, sessionId).catch(() => {});
    }
  }
  return { text: value.text, truncated: value.truncated };
}
