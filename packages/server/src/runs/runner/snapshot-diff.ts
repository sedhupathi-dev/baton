/**
 * Pure element- and content-based diff between two rendered snapshots (`SnapshotLine[]`).
 *
 * Matches elements by their stable public ref(s) first and ref-less context/text lines by `(ancestorKeys, content)`
 * multiset, so inserting a row or element never causes unrelated elements after it to look changed. Detects when
 * common elements changed relative order (e.g. after sorting a table), uses O(1) map lookups while building the
 * output tree, and stops early when `maxLength` is exceeded.
 */

import type { SnapshotLine } from "./snapshot.ts";

type DiffEntry = {
  ancestors: string[];
  /** Stable ancestor identity keys (by ref when present, else by content) so state changes on an ancestor don't mark every descendant changed. */
  ancestorKeys: string[];
  content: string;
  refs: string[];
};

type ChangeKind = "added" | "changed" | "removed";

type DiffEvent = {
  kind: ChangeKind;
  ancestors: string[];
  content: string;
};

type DiffTreeNode = {
  content: string;
  kind: "context" | ChangeKind;
  children: Map<string, DiffTreeNode>;
};

export type DiffResult = {
  changed: boolean;
  /** True when elements present in both snapshots changed their relative order (caller should emit a full snapshot). */
  reordered: boolean;
  /** True when diff generation stopped early because the diff would exceed `maxLength`. */
  tooLong: boolean;
  text: string;
};

function toEntries(lines: readonly SnapshotLine[]): DiffEntry[] {
  const entries: DiffEntry[] = [];
  const stack: Array<{ depth: number; content: string; key: string }> = [];
  for (const line of lines) {
    while (stack.length > 0 && (stack[stack.length - 1]?.depth ?? 0) >= line.depth) {
      stack.pop();
    }
    entries.push({
      ancestors: stack.map((s) => s.content),
      ancestorKeys: stack.map((s) => s.key),
      content: line.content,
      refs: line.refs,
    });
    if (line.hasChildren) {
      const key = line.refs.length > 0 ? `ref:${line.refs[0]}` : `txt:${line.content}`;
      stack.push({ depth: line.depth, content: line.content, key });
    }
  }
  return entries;
}

function samePath(a: readonly string[], b: readonly string[]): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

function pathKey(ancestors: readonly string[], content: string): string {
  return `${ancestors.join("\0")}\u0001${content}`;
}

function insertEvent(roots: Map<string, DiffTreeNode>, event: DiffEvent, seq: { n: number }): void {
  let map = roots;
  for (const ancestor of event.ancestors) {
    let found = map.get(ancestor);
    if (!found) {
      found = { content: ancestor, kind: "context", children: new Map() };
      map.set(ancestor, found);
    }
    map = found.children;
  }
  const existing = map.get(event.content);
  if (existing && existing.kind === "context") {
    existing.kind = event.kind;
  } else if (!existing) {
    map.set(event.content, { content: event.content, kind: event.kind, children: new Map() });
  } else {
    // Distinct duplicate sibling event (e.g. two identical added lines): keep both in order under a unique key.
    map.set(`${event.content}\0#${++seq.n}`, { content: event.content, kind: event.kind, children: new Map() });
  }
}

const PREFIX: Record<DiffTreeNode["kind"], string> = {
  context: "-",
  added: "[+]",
  changed: "[~]",
  removed: "[-]",
};

function renderDiffTree(
  nodes: Map<string, DiffTreeNode>,
  depth: number,
  out: string[],
  budget: { used: number; maxLength: number | undefined },
): boolean {
  const indent = "  ".repeat(depth);
  for (const node of nodes.values()) {
    const suffix = node.children.size > 0 || node.kind === "context" ? ":" : "";
    const line = `${indent}${PREFIX[node.kind]} ${node.content}${suffix}`;
    budget.used += (out.length > 0 ? 1 : 0) + line.length;
    if (budget.maxLength !== undefined && budget.used >= budget.maxLength) return false;
    out.push(line);
    if (node.children.size > 0 && !renderDiffTree(node.children, depth + 1, out, budget)) return false;
  }
  return true;
}

/**
 * Compares `prev` and `curr` snapshot lines by element (ref) and content.
 *
 * - Returns `{ changed: false, reordered: false, tooLong: false, text: "" }` when identical.
 * - Returns `{ changed: true, reordered: true, tooLong: false, text: "" }` when common elements changed order.
 * - Returns `{ changed: true, reordered: false, tooLong: true, text: "" }` if the diff reaches `maxLength`.
 */
export function diffSnapshotLines(prev: readonly SnapshotLine[], curr: readonly SnapshotLine[], maxLength?: number): DiffResult {
  const prevEntries = toEntries(prev);
  const currEntries = toEntries(curr);

  const prevMatched = new Uint8Array(prevEntries.length);
  const events: DiffEvent[] = [];
  let approxEventChars = 0;

  // 1. Index ref-bearing entries in `prev` by each ref they carry.
  const prevByRef = new Map<string, number>();
  for (let i = 0; i < prevEntries.length; i++) {
    const entry = prevEntries[i];
    if (!entry || entry.refs.length === 0) continue;
    for (const ref of entry.refs) {
      if (!prevByRef.has(ref)) prevByRef.set(ref, i);
    }
  }

  // 2. Index ref-less entries in `prev` as an O(1)-pop multiset keyed by (ancestorKeys, content).
  const prevNoRef = new Map<string, { indices: number[]; head: number }>();
  for (let i = 0; i < prevEntries.length; i++) {
    const entry = prevEntries[i];
    if (!entry || entry.refs.length > 0) continue;
    const key = pathKey(entry.ancestorKeys, entry.content);
    let bucket = prevNoRef.get(key);
    if (!bucket) {
      bucket = { indices: [], head: 0 };
      prevNoRef.set(key, bucket);
    }
    bucket.indices.push(i);
  }

  // 3. Walk `curr` in document order to find unchanged, changed, added, and reordered entries.
  let lastMatchedPrevIdx = -1;
  for (const currEntry of currEntries) {
    if (currEntry.refs.length > 0) {
      let matchedIdx: number | undefined;
      for (const ref of currEntry.refs) {
        const idx = prevByRef.get(ref);
        if (idx !== undefined && !prevMatched[idx]) {
          matchedIdx = idx;
          break;
        }
      }
      if (matchedIdx !== undefined) {
        if (matchedIdx < lastMatchedPrevIdx) {
          return { changed: true, reordered: true, tooLong: false, text: "" };
        }
        lastMatchedPrevIdx = matchedIdx;
        prevMatched[matchedIdx] = 1;
        const prevEntry = prevEntries[matchedIdx];
        if (!prevEntry || prevEntry.content !== currEntry.content || !samePath(prevEntry.ancestorKeys, currEntry.ancestorKeys)) {
          events.push({ kind: "changed", ancestors: currEntry.ancestors, content: currEntry.content });
          approxEventChars += currEntry.content.length + 5;
          if (maxLength !== undefined && approxEventChars >= maxLength) {
            return { changed: true, reordered: false, tooLong: true, text: "" };
          }
        }
      } else {
        events.push({ kind: "added", ancestors: currEntry.ancestors, content: currEntry.content });
        approxEventChars += currEntry.content.length + 5;
        if (maxLength !== undefined && approxEventChars >= maxLength) {
          return { changed: true, reordered: false, tooLong: true, text: "" };
        }
      }
    } else {
      const key = pathKey(currEntry.ancestorKeys, currEntry.content);
      const bucket = prevNoRef.get(key);
      const matchedIdx = bucket && bucket.head < bucket.indices.length ? bucket.indices[bucket.head++] : undefined;
      if (matchedIdx !== undefined) {
        // Identical lines without a ref can't be told apart: one of them going away isn't a new order.
        if (bucket?.indices.length === 1) {
          if (matchedIdx < lastMatchedPrevIdx) {
            return { changed: true, reordered: true, tooLong: false, text: "" };
          }
          lastMatchedPrevIdx = matchedIdx;
        }
        prevMatched[matchedIdx] = 1;
      } else {
        events.push({ kind: "added", ancestors: currEntry.ancestors, content: currEntry.content });
        approxEventChars += currEntry.content.length + 5;
        if (maxLength !== undefined && approxEventChars >= maxLength) {
          return { changed: true, reordered: false, tooLong: true, text: "" };
        }
      }
    }
  }

  // 4. Any unmatched `prev` entry was removed.
  for (let i = 0; i < prevEntries.length; i++) {
    if (prevMatched[i]) continue;
    const prevEntry = prevEntries[i];
    if (!prevEntry) continue;
    events.push({ kind: "removed", ancestors: prevEntry.ancestors, content: prevEntry.content });
    approxEventChars += prevEntry.content.length + 5;
    if (maxLength !== undefined && approxEventChars >= maxLength) {
      return { changed: true, reordered: false, tooLong: true, text: "" };
    }
  }

  if (events.length === 0) return { changed: false, reordered: false, tooLong: false, text: "" };

  const roots = new Map<string, DiffTreeNode>();
  const seq = { n: 0 };
  for (const ev of events) insertEvent(roots, ev, seq);
  const out: string[] = [];
  const ok = renderDiffTree(roots, 0, out, { used: 0, maxLength });
  if (!ok) return { changed: true, reordered: false, tooLong: true, text: "" };
  return { changed: true, reordered: false, tooLong: false, text: out.join("\n") };
}
