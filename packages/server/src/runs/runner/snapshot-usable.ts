/**
 * Pure renderer for `view: "usable"` snapshots.
 *
 * Keeps interactive elements (and pointer-cursor elements and frames) with refs and states, preserves important
 * context (headings, dialogs, alerts/status, named areas, named images, progressbars/meters, table headers,
 * compact single-line rows/list items, and error text next to invalid fields), shortens other running text to
 * 80 characters, drops link URLs, and unwraps nameless structural boxes.
 */

import { type AriaSnapshotNode, escapeName, escapeText, formatSnapshotLines, formatStates, type SnapshotLine } from "./snapshot.ts";

export const USABLE_HEADER = '# Shortened snapshot (usable view). Use view="full" (or omit --usable) to see everything.';

const MAX_RUNNING_TEXT = 80;

/** Roles that a user or agent can click, type in, choose from, or navigate into. */
const INTERACTIVE_ROLES = new Set([
  "button",
  "checkbox",
  "combobox",
  "frame",
  "iframe",
  "link",
  "listbox",
  "menuitem",
  "menuitemcheckbox",
  "menuitemradio",
  "option",
  "radio",
  "scrollbar",
  "searchbox",
  "slider",
  "spinbutton",
  "switch",
  "tab",
  "textbox",
  "treeitem",
]);

/** Roles whose full text is always preserved without truncation (never given refs unless pointer-clickable). */
const FULL_TEXT_CONTEXT_ROLES = new Set(["alert", "status", "log", "marquee"]);

/** Roles whose role, name, and value/text are preserved as context without ref (unless pointer-clickable). */
const NAMED_VALUE_CONTEXT_ROLES = new Set(["progressbar", "meter"]);

const DIALOG_ROLES = new Set(["dialog", "alertdialog"]);

/** Landmarks and semantic containers kept as context without ref when they contain kept children. */
const SEMANTIC_AREA_ROLES = new Set([
  "banner",
  "complementary",
  "contentinfo",
  "fieldset",
  "form",
  "grid",
  "list",
  "main",
  "menu",
  "menubar",
  "navigation",
  "search",
  "table",
  "tablist",
  "tabpanel",
  "toolbar",
  "tree",
  "treegrid",
]);

/** Container roles only kept as context when they have an accessible name. */
const NAMED_ONLY_AREA_ROLES = new Set(["article", "feed", "group", "region", "section"]);

/** Containers that shouldn't be flattened into a single row/listitem line. */
const COMPLEX_NESTED_ROLES = new Set(["alertdialog", "dialog", "form", "frame", "grid", "iframe", "list", "table", "treegrid"]);

/** Interactive roles whose children should be traversed into the tree (e.g. options in a combobox, docs in an iframe). */
const CONTAINER_INTERACTIVE_ROLES = new Set(["combobox", "frame", "iframe", "listbox", "treeitem"]);

export function isInteractiveNode(node: AriaSnapshotNode): boolean {
  return INTERACTIVE_ROLES.has(node.role) || node.cursor === "pointer";
}

function isClosedChoiceList(node: AriaSnapshotNode): boolean {
  return (
    (node.role === "combobox" || node.role === "listbox") &&
    node.expanded !== true &&
    Boolean(node.children?.some((c) => c.role === "option"))
  );
}

function shortenRunningText(raw: string): string {
  const trimmed = raw.trim();
  if (trimmed.length <= MAX_RUNNING_TEXT) return trimmed;
  return `${trimmed.slice(0, MAX_RUNNING_TEXT - 1)}…`;
}

function hasInvalidDescendant(node: AriaSnapshotNode): boolean {
  if (node.invalid) return true;
  if (!node.children) return false;
  return node.children.some(hasInvalidDescendant);
}

function hasInteractiveDescendant(node: AriaSnapshotNode): boolean {
  if (!node.children) return false;
  for (const child of node.children) {
    if (isInteractiveNode(child) || hasInteractiveDescendant(child)) return true;
  }
  return false;
}

/** Collects all plain text inside a node (used for alerts, headings, and unnamed pointer-clickable boxes). */
function collectText(node: AriaSnapshotNode): string {
  const parts: string[] = [];
  const visit = (n: AriaSnapshotNode) => {
    if (n.role === "text") {
      const t = (n.text ?? "").trim();
      if (t) parts.push(t);
      return;
    }
    if (n.text?.trim()) parts.push(n.text.trim());
    if (n.children) {
      for (const c of n.children) visit(c);
    } else if (n.name?.trim() && n.role !== "text") {
      parts.push(n.name.trim());
    }
  };
  visit(node);
  return parts.join(" ");
}

/** Formats an interactive node's header (role, name, states, placeholder if empty, ref, pointer cursor). */
function formatInteractiveHeader(node: AriaSnapshotNode, mapRef?: (rawRef: string) => string): { header: string; refs: string[] } {
  let header = node.role;
  if (node.name !== undefined && node.name !== "") header += ` ${escapeName(node.name)}`;
  header += formatStates(node, { includeActive: false });
  if (node.placeholder !== undefined && node.placeholder !== "" && !node.text) {
    header += ` [placeholder=${escapeName(node.placeholder)}]`;
  }
  const refs: string[] = [];
  if (node.ref) {
    const mapped = mapRef ? mapRef(node.ref) : node.ref;
    refs.push(mapped);
    header += ` [ref=${mapped}]`;
  }
  if (node.cursor === "pointer") header += " [cursor=pointer]";
  return { header, refs };
}

/** Formats a progressbar or meter node with its role, name, states, and value/text. */
function formatNamedValueContext(node: AriaSnapshotNode): string | null {
  let header = node.role;
  if (node.name?.trim()) header += ` ${escapeName(node.name.trim())}`;
  header += formatStates(node, { includeActive: false });
  const val = node.text?.trim() || (node.children?.length ? collectText(node) : "");
  if (!val && !node.name?.trim()) return null;
  return val ? `${header}: ${escapeText(val)}` : header;
}

/** True when a table row contains only column/row header cells. */
function isHeaderRow(node: AriaSnapshotNode): boolean {
  const cells = (node.children ?? []).filter((c) => c.role !== "text" || Boolean(c.text?.trim()));
  if (cells.length === 0) return false;
  return cells.every((c) => c.role === "columnheader" || c.role === "rowheader");
}

/** True when a sibling node is non-interactive running text that could be an error message next to an invalid field. */
function isPlainTextSibling(node: AriaSnapshotNode): boolean {
  if (
    isInteractiveNode(node) ||
    DIALOG_ROLES.has(node.role) ||
    SEMANTIC_AREA_ROLES.has(node.role) ||
    NAMED_VALUE_CONTEXT_ROLES.has(node.role) ||
    node.role === "heading" ||
    node.role === "img"
  ) {
    return false;
  }
  if (hasInteractiveDescendant(node)) return false;
  return collectText(node).length > 0;
}

/** Renders a `row` or `listitem` compactly onto one line with its texts and interactive controls. */
function renderCompactEntry(node: AriaSnapshotNode, depth: number, lines: SnapshotLine[], mapRef?: (rawRef: string) => string): void {
  const headerRow = node.role === "row" && isHeaderRow(node);
  const parts: string[] = [];
  const rowRefs: string[] = [];
  const complexChildren: AriaSnapshotNode[] = [];
  const state = { afterInvalid: false };

  const collectInline = (children: readonly AriaSnapshotNode[], inHeader: boolean, skipParentName?: string) => {
    for (const child of children) {
      if (COMPLEX_NESTED_ROLES.has(child.role)) {
        complexChildren.push(child);
        state.afterInvalid = false;
        continue;
      }
      if (state.afterInvalid && isPlainTextSibling(child)) {
        const msg = collectText(child);
        if (msg) {
          parts.push(FULL_TEXT_CONTEXT_ROLES.has(child.role) ? `${child.role}: ${escapeText(msg)}` : escapeText(msg));
        }
        continue;
      }
      if (FULL_TEXT_CONTEXT_ROLES.has(child.role) && child.cursor !== "pointer") {
        const msg = child.name?.trim() || collectText(child);
        if (msg) parts.push(`${child.role}: ${escapeText(msg)}`);
        continue;
      }
      if (NAMED_VALUE_CONTEXT_ROLES.has(child.role) && child.cursor !== "pointer") {
        const formatted = formatNamedValueContext(child);
        if (formatted) parts.push(formatted);
        continue;
      }
      if (child.role === "img" && child.cursor !== "pointer") {
        if (child.name?.trim()) parts.push(`img ${escapeName(shortenRunningText(child.name))}`);
        continue;
      }
      if (isInteractiveNode(child)) {
        const { header, refs } = formatInteractiveHeader(child, mapRef);
        const ownText = child.text?.trim() ?? "";
        rowRefs.push(...refs);

        if (isClosedChoiceList(child)) {
          const opts = (child.children ?? []).filter((o) => o.role === "option");
          const selected = opts.flatMap((o) => (o.selected && o.name ? [`[selected=${escapeName(o.name)}]`] : []));
          const withinHint = refs[0]
            ? `(${opts.length} options; use within="${refs[0]}" to list)`
            : `(${opts.length} options; use within to list)`;
          const entry = [ownText ? `${header}: ${escapeText(ownText)}` : header, ...selected, withinHint].join(" ");
          parts.push(entry);
        } else {
          parts.push(ownText ? `${header}: ${escapeText(ownText)}` : header);
          if (child.children && child.children.length > 0) {
            collectInline(child.children, inHeader, child.name?.trim());
          }
        }

        state.afterInvalid = hasInvalidDescendant(child);
        continue;
      }
      if (child.role === "text") {
        const raw = child.text?.trim() ?? "";
        if (raw && (!skipParentName || raw !== skipParentName)) {
          parts.push(escapeText(inHeader || state.afterInvalid ? raw : shortenRunningText(raw)));
        }
        continue;
      }
      if (child.role === "cell" || child.role === "gridcell" || child.role === "columnheader" || child.role === "rowheader") {
        const cellInHeader = inHeader || child.role === "columnheader" || child.role === "rowheader";
        if (child.children && child.children.length > 0) {
          const before = parts.length;
          collectInline(child.children, cellInHeader);
          if (parts.length === before && child.name?.trim()) {
            parts.push(escapeText(cellInHeader || state.afterInvalid ? child.name.trim() : shortenRunningText(child.name)));
          }
        } else {
          const raw = (child.text?.trim() || child.name?.trim() || "").trim();
          if (raw) parts.push(escapeText(cellInHeader || state.afterInvalid ? raw : shortenRunningText(raw)));
        }
        continue;
      }
      // Generic/wrapper inside a row or listitem: recurse into its children or extract its text.
      if (child.children && child.children.length > 0) {
        collectInline(child.children, inHeader, skipParentName);
      } else {
        const raw = (child.text?.trim() || child.name?.trim() || "").trim();
        if (raw && (!skipParentName || raw !== skipParentName)) {
          parts.push(escapeText(inHeader || state.afterInvalid ? raw : shortenRunningText(raw)));
        }
      }
    }
  };

  if (node.children && node.children.length > 0) {
    collectInline(node.children, headerRow);
  } else if (node.text?.trim()) {
    parts.push(escapeText(headerRow ? node.text.trim() : shortenRunningText(node.text)));
  }

  const clickableSelf = node.cursor === "pointer";
  if (parts.length === 0 && complexChildren.length === 0 && !clickableSelf && !node.name?.trim()) {
    return;
  }

  let header = node.role;
  if (headerRow) header += " [header]";
  if (node.name?.trim() && parts.length === 0) header += ` ${escapeName(node.name.trim())}`;
  header += formatStates(node, { includeActive: false });
  if (clickableSelf && node.ref) {
    const mapped = mapRef ? mapRef(node.ref) : node.ref;
    rowRefs.unshift(mapped);
    header += ` [ref=${mapped}]`;
  }
  if (clickableSelf) header += " [cursor=pointer]";

  const nestedLines: SnapshotLine[] = [];
  if (complexChildren.length > 0) {
    renderSiblings(complexChildren, depth + 1, nestedLines, mapRef);
  }

  const content = parts.length > 0 ? `${header}: ${parts.join(" | ")}` : header;
  lines.push({ depth, content, hasChildren: nestedLines.length > 0, refs: rowRefs });
  for (const l of nestedLines) lines.push(l);
}

function renderSiblings(
  nodes: readonly AriaSnapshotNode[],
  depth: number,
  lines: SnapshotLine[],
  mapRef?: (rawRef: string) => string,
): void {
  let afterInvalid = false;
  for (const node of nodes) {
    if (afterInvalid && isPlainTextSibling(node)) {
      // Keep error text immediately following an invalid field in full (without 80-char truncation).
      const text = collectText(node);
      if (text) {
        const label = FULL_TEXT_CONTEXT_ROLES.has(node.role) ? node.role : "text";
        lines.push({ depth, content: `${label}: ${escapeText(text)}`, hasChildren: false, refs: [] });
      }
      continue;
    }

    renderUsableNode(node, depth, lines, mapRef);

    if (hasInvalidDescendant(node)) {
      afterInvalid = true;
    } else if (isInteractiveNode(node) || node.role === "heading" || DIALOG_ROLES.has(node.role) || SEMANTIC_AREA_ROLES.has(node.role)) {
      afterInvalid = false;
    }
  }
}

function renderUsableNode(node: AriaSnapshotNode, depth: number, lines: SnapshotLine[], mapRef?: (rawRef: string) => string): void {
  // 1. Plain text leaf: shorten to 80 chars.
  if (node.role === "text") {
    const raw = node.text?.trim() ?? "";
    if (!raw) return;
    lines.push({ depth, content: `text: ${escapeText(shortenRunningText(raw))}`, hasChildren: false, refs: [] });
    return;
  }

  // 2. Alerts and status messages: always kept in full, without ref (unless pointer-clickable).
  if (FULL_TEXT_CONTEXT_ROLES.has(node.role) && node.cursor !== "pointer") {
    const childInteractive = hasInteractiveDescendant(node);
    const fullText = node.name?.trim() || (!childInteractive ? collectText(node) : "");
    if (childInteractive && node.children?.length) {
      const childLines: SnapshotLine[] = [];
      renderSiblings(node.children, depth + 1, childLines, mapRef);
      let header = node.role;
      if (node.name?.trim()) header += ` ${escapeName(node.name.trim())}`;
      lines.push({ depth, content: header, hasChildren: childLines.length > 0, refs: [] });
      for (const l of childLines) lines.push(l);
      return;
    }
    if (fullText) {
      lines.push({ depth, content: `${node.role}: ${escapeText(fullText)}`, hasChildren: false, refs: [] });
    }
    return;
  }

  // 3. Compact table rows and list items (one line with texts + elements).
  if (node.role === "row" || node.role === "listitem") {
    renderCompactEntry(node, depth, lines, mapRef);
    return;
  }

  // 4. Interactive elements, pointer-cursor elements, and frames: kept WITH ref and states (no link URLs).
  if (isInteractiveNode(node)) {
    const { header, refs } = formatInteractiveHeader(node, mapRef);
    const children = node.children ?? [];
    const shouldRecurse = CONTAINER_INTERACTIVE_ROLES.has(node.role) || hasInteractiveDescendant(node);

    if (shouldRecurse && children.length > 0) {
      const childLines: SnapshotLine[] = [];
      renderSiblings(children, depth + 1, childLines, mapRef);
      if (childLines.length > 0) {
        lines.push({ depth, content: header, hasChildren: true, refs });
        if (node.text?.trim()) {
          lines.push({ depth: depth + 1, content: `text: ${escapeText(node.text.trim())}`, hasChildren: false, refs: [] });
        }
        for (const l of childLines) lines.push(l);
        return;
      }
    }

    let value = node.text?.trim() ?? "";
    if (!value && !node.name && children.length > 0) {
      value = shortenRunningText(collectText(node));
    }
    if (value) {
      lines.push({ depth, content: `${header}: ${escapeText(value)}`, hasChildren: false, refs });
    } else {
      lines.push({ depth, content: header, hasChildren: false, refs });
    }
    return;
  }

  // 5. Named images: keep role and shortened name (at most 80 chars), without ref.
  if (node.role === "img") {
    if (node.name?.trim()) {
      lines.push({ depth, content: `img ${escapeName(shortenRunningText(node.name))}`, hasChildren: false, refs: [] });
    }
    return;
  }

  // 6. Progressbars and meters: keep role, name, states, and value/text without ref.
  if (NAMED_VALUE_CONTEXT_ROLES.has(node.role)) {
    const formatted = formatNamedValueContext(node);
    if (formatted) lines.push({ depth, content: formatted, hasChildren: false, refs: [] });
    return;
  }

  // 7. Headings: kept in full without ref (preserving any interactive children like links inside a heading).
  if (node.role === "heading") {
    let header = "heading";
    const title = node.name?.trim() || (!hasInteractiveDescendant(node) ? collectText(node) : "");
    if (title) header += ` ${escapeName(title)}`;
    header += formatStates(node, { includeActive: false });

    if (hasInteractiveDescendant(node) && node.children?.length) {
      const childLines: SnapshotLine[] = [];
      renderSiblings(node.children, depth + 1, childLines, mapRef);
      lines.push({ depth, content: header, hasChildren: childLines.length > 0, refs: [] });
      for (const l of childLines) lines.push(l);
      return;
    }
    if (title) {
      lines.push({ depth, content: header, hasChildren: false, refs: [] });
    }
    return;
  }

  // 8. Dialogs: always kept as context without ref, with their children.
  if (DIALOG_ROLES.has(node.role)) {
    let header = node.role;
    if (node.name?.trim()) header += ` ${escapeName(node.name.trim())}`;
    const childLines: SnapshotLine[] = [];
    if (node.children?.length) renderSiblings(node.children, depth + 1, childLines, mapRef);
    if (childLines.length === 0 && !node.name?.trim()) return;
    lines.push({ depth, content: header, hasChildren: childLines.length > 0, refs: [] });
    for (const l of childLines) lines.push(l);
    return;
  }

  // 9. Page areas / landmarks: kept without ref when meaningful and non-empty.
  const keepArea = SEMANTIC_AREA_ROLES.has(node.role) || (NAMED_ONLY_AREA_ROLES.has(node.role) && Boolean(node.name?.trim()));
  if (keepArea) {
    const childLines: SnapshotLine[] = [];
    if (node.children?.length) renderSiblings(node.children, depth + 1, childLines, mapRef);
    if (childLines.length === 0) return;
    let header = node.role;
    if (node.name?.trim()) header += ` ${escapeName(node.name.trim())}`;
    lines.push({ depth, content: header, hasChildren: true, refs: [] });
    for (const l of childLines) lines.push(l);
    return;
  }

  // 10. Nameless structural boxes (generic, paragraph, rowgroup, none, presentation, etc.): disappear, children move up.
  if (node.children && node.children.length > 0) {
    renderSiblings(node.children, depth, lines, mapRef);
    return;
  }

  // Leaf running text inside a paragraph or generic box: keep shortened to 80 chars.
  const raw = node.text?.trim() ?? "";
  if (raw) {
    lines.push({ depth, content: `text: ${escapeText(shortenRunningText(raw))}`, hasChildren: false, refs: [] });
  }
}

/** Renders an `ariaSnapshotJSON({ mode: "ai" })` tree into structured `usable` lines (without the header banner). */
export function renderUsableSnapshotLines(nodes: readonly AriaSnapshotNode[], mapRef?: (rawRef: string) => string): SnapshotLine[] {
  const lines: SnapshotLine[] = [];
  renderSiblings(nodes, 0, lines, mapRef);
  return lines;
}

/** Renders an `ariaSnapshotJSON({ mode: "ai" })` tree to shortened `usable` text with the explanatory first line. */
export function renderUsableSnapshot(
  nodes: readonly AriaSnapshotNode[],
  mapRef?: (rawRef: string) => string,
  header: string = USABLE_HEADER,
): string {
  const body = formatSnapshotLines(renderUsableSnapshotLines(nodes, mapRef));
  return body ? `${header}\n${body}` : header;
}
