/**
 * Pure renderer for Playwright's `ariaSnapshotJSON({ mode: "ai" })` tree.
 *
 * Produces a readable, YAML-like accessibility tree with element refs while ensuring untrusted page strings
 * (names, text, URLs, placeholders) are escaped onto a single line so page content can never start a new tree
 * item or forge a ref.
 */

export type AriaSnapshotNode = {
  role: string;
  name?: string;
  text?: string;
  ref?: string;
  children?: AriaSnapshotNode[];
  checked?: boolean | "mixed";
  disabled?: boolean;
  expanded?: boolean;
  active?: boolean;
  invalid?: boolean;
  level?: number;
  pressed?: boolean | "mixed";
  selected?: boolean;
  cursor?: string;
  url?: string;
  placeholder?: string;
};

/** One structured line of a rendered snapshot, used by both `full` and `usable` views and by `snapshot-diff.ts`. */
export type SnapshotLine = {
  /** Indentation depth (0, 1, 2, ...). */
  depth: number;
  /** Rendered line content after `- ` (without a trailing structural `:` for block containers). */
  content: string;
  /** True when this line opens a block of child lines (rendered with a trailing `:`). */
  hasChildren: boolean;
  /** Genuine public ref(s) emitted on this line, used as stable element identity when comparing snapshots. */
  refs: string[];
};

/** Maximum length (in characters) of any snapshot returned to a caller before line-aligned truncation. */
export const MAX_SNAPSHOT_CHARS = 40_000;

// C0 controls (U+0000..U+001F), DEL + C1 controls (U+007F..U+009F, incl. U+0085 NEL), and Unicode line/paragraph separators.
// biome-ignore lint/suspicious/noControlCharactersInRegex: intentionally escaping all control characters from untrusted page text
const CONTROL_OR_LINE_SEP_RE = /[\u0000-\u001f\u007f-\u009f\u2028\u2029]/g;
const EXTRA_CONTROL_RE = /[\u007f-\u009f\u2028\u2029]/g;

function escapeControl(ch: string): string {
  if (ch === "\n") return "\\n";
  if (ch === "\r") return "\\r";
  if (ch === "\t") return "\\t";
  return `\\u${ch.charCodeAt(0).toString(16).padStart(4, "0")}`;
}

/** Escapes single-line text values so untrusted page content cannot inject newlines, terminal escapes, or fake ref tokens. */
export function escapeText(value: string): string {
  return value
    .replace(/\\/g, "\\\\")
    .replace(CONTROL_OR_LINE_SEP_RE, escapeControl)
    .replace(/\[ref=/g, "[ref\\=");
}

/** Escapes an accessible name inside double quotes so it stays on one line and cannot look like a ref or emit control chars. */
export function escapeName(value: string): string {
  return JSON.stringify(value)
    .replace(EXTRA_CONTROL_RE, escapeControl)
    .replace(/\[ref=/g, "[ref\\=");
}

export function formatStates(node: AriaSnapshotNode, { includeActive = true }: { includeActive?: boolean } = {}): string {
  const parts: string[] = [];
  if (node.checked === "mixed") parts.push("[checked=mixed]");
  else if (node.checked) parts.push("[checked]");
  if (node.disabled) parts.push("[disabled]");
  if (node.expanded === true) parts.push("[expanded]");
  if (includeActive && node.active) parts.push("[active]");
  if (node.invalid) parts.push("[invalid]");
  if (typeof node.level === "number") parts.push(`[level=${node.level}]`);
  if (node.pressed === "mixed") parts.push("[pressed=mixed]");
  else if (node.pressed) parts.push("[pressed]");
  if (node.selected) parts.push("[selected]");
  return parts.length > 0 ? ` ${parts.join(" ")}` : "";
}

function renderNode(node: AriaSnapshotNode, depth: number, lines: SnapshotLine[], mapRef?: (rawRef: string) => string): void {
  if (node.role === "text") {
    lines.push({ depth, content: `text: ${escapeText(node.text ?? "")}`, hasChildren: false, refs: [] });
    return;
  }

  let header = node.role;
  if (node.name !== undefined && node.name !== "") header += ` ${escapeName(node.name)}`;
  header += formatStates(node);
  const refs: string[] = [];
  if (node.ref) {
    const mapped = mapRef ? mapRef(node.ref) : node.ref;
    refs.push(mapped);
    header += ` [ref=${mapped}]`;
  }
  if (node.cursor) header += ` [cursor=${node.cursor}]`;

  const extraProps: string[] = [];
  if (node.url !== undefined && node.url !== "") extraProps.push(`/url: ${escapeText(node.url)}`);
  if (node.placeholder !== undefined && node.placeholder !== "") extraProps.push(`/placeholder: ${escapeText(node.placeholder)}`);

  const children = node.children ?? [];
  const hasBlockBody = children.length > 0 || extraProps.length > 0;

  if (!hasBlockBody) {
    if (node.text !== undefined && node.text !== "") {
      lines.push({ depth, content: `${header}: ${escapeText(node.text)}`, hasChildren: false, refs });
    } else {
      lines.push({ depth, content: header, hasChildren: false, refs });
    }
    return;
  }

  lines.push({ depth, content: header, hasChildren: true, refs });
  for (const prop of extraProps) lines.push({ depth: depth + 1, content: prop, hasChildren: false, refs: [] });
  if (node.text !== undefined && node.text !== "") {
    lines.push({ depth: depth + 1, content: `text: ${escapeText(node.text)}`, hasChildren: false, refs: [] });
  }
  for (const child of children) {
    renderNode(child, depth + 1, lines, mapRef);
  }
}

/** Formats structured `SnapshotLine` entries into YAML-like text. */
export function formatSnapshotLines(lines: readonly SnapshotLine[]): string {
  return lines.map((line) => `${"  ".repeat(line.depth)}- ${line.content}${line.hasChildren ? ":" : ""}`).join("\n");
}

/** Collects every genuine `ref` field from an `ariaSnapshotJSON` tree in traversal order. */
export function collectAriaRefs(nodes: readonly AriaSnapshotNode[]): string[] {
  const refs: string[] = [];
  const visit = (list: readonly AriaSnapshotNode[]) => {
    for (const node of list) {
      if (node.ref) refs.push(node.ref);
      if (node.children) visit(node.children);
    }
  };
  visit(nodes);
  return refs;
}

/** Finds the node with the given raw ref anywhere in an `ariaSnapshotJSON` tree, or `null` if absent. */
export function findAriaSubtree(nodes: readonly AriaSnapshotNode[], rawRef: string): AriaSnapshotNode | null {
  for (const node of nodes) {
    if (node.ref === rawRef) return node;
    if (node.children) {
      const found = findAriaSubtree(node.children, rawRef);
      if (found) return found;
    }
  }
  return null;
}

/** Renders an `ariaSnapshotJSON({ mode: "ai" })` tree into structured lines, mapping genuine element refs via `mapRef`. */
export function renderAriaSnapshotLines(nodes: readonly AriaSnapshotNode[], mapRef?: (rawRef: string) => string): SnapshotLine[] {
  const lines: SnapshotLine[] = [];
  for (const node of nodes) renderNode(node, 0, lines, mapRef);
  return lines;
}

/** Renders an `ariaSnapshotJSON({ mode: "ai" })` tree to text, mapping genuine element refs via `mapRef`. */
export function renderAriaSnapshot(nodes: readonly AriaSnapshotNode[], mapRef?: (rawRef: string) => string): string {
  return formatSnapshotLines(renderAriaSnapshotLines(nodes, mapRef));
}

/**
 * Cuts a snapshot at a line boundary when it exceeds `maxChars`, appending a note with the number of omitted lines
 * and a pointer to `within`.
 */
export function capSnapshotLength(text: string, maxChars: number = MAX_SNAPSHOT_CHARS): { text: string; truncated: boolean } {
  if (text.length <= maxChars) return { text, truncated: false };
  const lines = text.split("\n");
  const footer = (omitted: number) =>
    `# Truncated: ${omitted} more ${omitted === 1 ? "line" : "lines"} omitted (over ${maxChars.toLocaleString("en-US")} characters). Use within="<ref>" (or --within <ref>) to inspect a smaller area.`;

  const kept: string[] = [];
  let used = 0;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i] ?? "";
    const omittedAfter = lines.length - (i + 1);
    const nextUsed = used + (kept.length > 0 ? 1 : 0) + line.length;
    const needed = nextUsed + 1 + footer(omittedAfter).length;
    if (needed > maxChars) break;
    kept.push(line);
    used = nextUsed;
  }

  const omitted = lines.length - kept.length;
  const note = footer(omitted);
  return {
    text: kept.length > 0 ? `${kept.join("\n")}\n${note}` : note,
    truncated: true,
  };
}
