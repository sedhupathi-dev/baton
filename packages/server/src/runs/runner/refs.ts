import { randomBytes } from "node:crypto";
import type { SnapshotView } from "@baton/shared";
import type { Frame, JSHandle, Locator, Page } from "playwright-core";
import { maskSecretFieldsInAriaTree } from "./secret-fields.ts";
import {
  type AriaSnapshotNode,
  capSnapshotLength,
  collectAriaRefs,
  findAriaSubtree,
  formatSnapshotLines,
  renderAriaSnapshotLines,
  type SnapshotLine,
} from "./snapshot.ts";
import { diffSnapshotLines } from "./snapshot-diff.ts";
import { renderUsableSnapshotLines, USABLE_HEADER } from "./snapshot-usable.ts";

const ALPHABET = "abcdefghijklmnopqrstuvwxyz0123456789";

/** Generates a short session prefix (e.g. `k7m2`) so refs from different connections can never collide. */
export function newRefSessionId(): string {
  const bytes = randomBytes(4);
  let out = "";
  for (const b of bytes) out += ALPHABET[b % ALPHABET.length];
  return out;
}

type FrameDoc = {
  id: number;
  frame: Frame;
  handle: JSHandle;
};

type StoredRef = {
  raw: string;
  doc: FrameDoc;
};

export type SnapshotOptions = {
  view?: SnapshotView | undefined;
  changes?: boolean | undefined;
  within?: string | undefined;
};

export type SnapshotBase = {
  key: string;
  docId: number;
  withinDocId: number | null;
  lines: SnapshotLine[];
};

export type SnapshotOutput = {
  text: string;
  truncated: boolean;
  base: SnapshotBase | null;
};

const FRAME_PREFIX_RE = /^(f\d+)e\d+$/;

function framePrefixOf(rawRef: string): string {
  return FRAME_PREFIX_RE.exec(rawRef)?.[1] ?? "";
}

async function isSameDocument(doc: FrameDoc): Promise<boolean> {
  if (doc.frame.isDetached()) return false;
  return doc.handle.evaluate((d) => d === (globalThis as { document?: unknown }).document).catch(() => false);
}

function fullFallbackHeader(view: SnapshotView, reason: string): string {
  if (view === "usable") {
    return `# Shortened snapshot (usable view; ${reason}). Use view="full" (or omit --usable) to see everything.`;
  }
  return `# Full snapshot (${reason}).`;
}

/**
 * Tracks valid element refs for one kept page-tool connection, bound to the exact live `Document` object of each
 * frame.
 *
 * - Same-document address changes (`history.pushState`, `replaceState`, `#hash` links) keep refs valid.
 * - Reloading or navigating a frame creates a new `Document`, invalidating only that frame's refs immediately.
 * - Refs from earlier connections, untrusted page text, or removed elements are rejected immediately (no 10 s wait).
 */
export function createRefRegistry(page: Page, sessionId: string = newRefSessionId()) {
  let nextDocId = 0;
  const frameDocs = new Map<Frame, FrameDoc>();
  const refs = new Map<string, StoredRef>();

  async function currentDocOf(frame: Frame): Promise<FrameDoc | null> {
    if (frame.isDetached()) return null;
    const existing = frameDocs.get(frame);
    if (existing) {
      if (await isSameDocument(existing)) return existing;
      // The frame loaded a new document: dispose the old handle and drop refs tied to it.
      frameDocs.delete(frame);
      for (const [k, v] of refs) {
        if (v.doc === existing) refs.delete(k);
      }
      await existing.handle.dispose().catch(() => {});
    }
    const handle = await frame.evaluateHandle(() => (globalThis as { document?: unknown }).document).catch(() => null);
    if (!handle) return null;
    const doc: FrameDoc = { id: ++nextDocId, frame, handle };
    frameDocs.set(frame, doc);
    return doc;
  }

  /** Validates a public ref against its live `Document` and DOM presence, returning both the entry and its `Locator`. */
  async function resolveEntry(publicRef: string): Promise<{ entry: StoredRef; locator: Locator }> {
    const entry = refs.get(publicRef);
    if (!entry) {
      throw new Error(`ref "${publicRef}" is invalid or stale; take a new snapshot`);
    }
    if (!(await isSameDocument(entry.doc))) {
      refs.delete(publicRef);
      throw new Error(`ref "${publicRef}" is stale (the page or frame reloaded); take a new snapshot`);
    }
    const locator = page.getByRef(entry.raw);
    const count = await locator.count().catch(() => 0);
    if (count === 0) {
      throw new Error(`ref "${publicRef}" is no longer on the page; take a new snapshot`);
    }
    // Verify the resolved element actually belongs to the exact same Document object (guards against iframe renumbering).
    const el = await locator.elementHandle({ timeout: 500 }).catch(() => null);
    if (!el) {
      throw new Error(`ref "${publicRef}" is no longer on the page; take a new snapshot`);
    }
    try {
      const matchesDoc = await el.evaluate((node, doc) => node.ownerDocument === doc, entry.doc.handle).catch(() => false);
      if (!matchesDoc) {
        refs.delete(publicRef);
        throw new Error(`ref "${publicRef}" is stale (the page or frame reloaded); take a new snapshot`);
      }
    } finally {
      await el.dispose().catch(() => {});
    }
    return { entry, locator };
  }

  /**
   * Captures `ariaSnapshotJSON({ mode: "ai" })`, binds each ref to its frame's live `Document`, applies `view`,
   * `within`, `changes`, and the 40,000-character length cap, and returns both the text and the next comparison base.
   */
  async function captureSnapshot(options: SnapshotOptions = {}, prevBase: SnapshotBase | null = null): Promise<SnapshotOutput> {
    const view: SnapshotView = options.view ?? "full";
    const wantChanges = options.changes === true;
    const within = options.within;
    const key = `${view}:${within ?? ""}`;

    let withinEntry: StoredRef | null = null;
    if (within !== undefined) {
      withinEntry = (await resolveEntry(within)).entry;
    }

    const MAX_ATTEMPTS = 3;
    let nodes: AriaSnapshotNode[] = [];
    let mainDoc: FrameDoc | null = null;

    for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt++) {
      const docBefore = await currentDocOf(page.mainFrame());
      const rawTree = (await page.ariaSnapshotJSON({ mode: "ai" })) as AriaSnapshotNode[];
      const docAfter = await currentDocOf(page.mainFrame());
      if (docBefore && docAfter && docBefore === docAfter) {
        nodes = Array.isArray(rawTree) ? rawTree : [];
        mainDoc = docAfter;
        break;
      }
    }
    if (!mainDoc) {
      throw new Error("the page kept navigating while taking a snapshot; try again");
    }

    let targetNodes: AriaSnapshotNode[] = nodes;
    if (withinEntry) {
      const sub = findAriaSubtree(nodes, withinEntry.raw);
      if (!sub) {
        throw new Error(`ref "${within}" is no longer on the page; take a new snapshot`);
      }
      targetNodes = [sub];
    }

    await maskSecretFieldsInAriaTree(page, targetNodes);

    const allRawRefs = collectAriaRefs(targetNodes);

    // Resolve the FrameDoc for the main frame and for each distinct iframe prefix (`f1`, `f2`, ...) seen in the tree.
    const docByPrefix = new Map<string, FrameDoc>([["", mainDoc]]);

    const sampleByPrefix = new Map<string, string>();
    for (const raw of allRawRefs) {
      const prefix = framePrefixOf(raw);
      if (prefix && !sampleByPrefix.has(prefix)) sampleByPrefix.set(prefix, raw);
    }

    for (const [prefix, sampleRaw] of sampleByPrefix) {
      const el = await page
        .getByRef(sampleRaw)
        .elementHandle({ timeout: 500 })
        .catch(() => null);
      if (!el) continue;
      try {
        const owner = await el.ownerFrame().catch(() => null);
        if (!owner) continue;
        const doc = await currentDocOf(owner);
        if (!doc) continue;
        // Verify the sample element belongs to the exact Document handle we're storing; if the frame reloaded in
        // between, leave this frame's refs unregistered so they can never bind to the wrong document.
        const matchesDoc = await el.evaluate((node, d) => node.ownerDocument === d, doc.handle).catch(() => false);
        if (matchesDoc) docByPrefix.set(prefix, doc);
      } finally {
        await el.dispose().catch(() => {});
      }
    }

    const mapRef = (raw: string) => {
      const prefix = framePrefixOf(raw);
      const doc = docByPrefix.get(prefix);
      if (!doc) return `${sessionId}-0-${raw}`;
      const publicRef = `${sessionId}-${doc.id}-${raw}`;
      refs.set(publicRef, { raw, doc });
      return publicRef;
    };

    const lines = view === "usable" ? renderUsableSnapshotLines(targetNodes, mapRef) : renderAriaSnapshotLines(targetNodes, mapRef);
    const body = formatSnapshotLines(lines);
    const fullText = view === "usable" ? (body ? `${USABLE_HEADER}\n${body}` : USABLE_HEADER) : body;
    const withinDocId = withinEntry?.doc.id ?? null;

    let rawOutput = fullText;
    if (wantChanges) {
      if (!prevBase) {
        const header = fullFallbackHeader(view, "no previous snapshot to compare with");
        rawOutput = body ? `${header}\n${body}` : header;
      } else if (prevBase.docId !== mainDoc.id || prevBase.withinDocId !== withinDocId) {
        const header = fullFallbackHeader(view, "page reloaded or navigated since last snapshot");
        rawOutput = body ? `${header}\n${body}` : header;
      } else {
        const diffHeader = view === "usable" ? "# Changes since last snapshot (usable view)." : "# Changes since last snapshot.";
        const diffBudget = Math.max(0, fullText.length - diffHeader.length - 1);
        const diff = diffSnapshotLines(prevBase.lines, lines, diffBudget);
        if (!diff.changed) {
          rawOutput = view === "usable" ? "# No changes since last snapshot (usable view)." : "# No changes since last snapshot.";
        } else if (diff.reordered) {
          const header = fullFallbackHeader(view, "element order changed since last snapshot");
          rawOutput = body ? `${header}\n${body}` : header;
        } else if (diff.tooLong) {
          const header = fullFallbackHeader(view, "changes would be longer than the full snapshot");
          rawOutput = body ? `${header}\n${body}` : header;
        } else {
          const diffOutput = `${diffHeader}\n${diff.text}`;
          if (diffOutput.length >= fullText.length) {
            const header = fullFallbackHeader(view, "changes would be longer than the full snapshot");
            rawOutput = body ? `${header}\n${body}` : header;
          } else {
            rawOutput = diffOutput;
          }
        }
      }
    }

    const { text, truncated } = capSnapshotLength(rawOutput);
    const base: SnapshotBase | null = truncated ? null : { key, docId: mainDoc.id, withinDocId, lines };
    return { text, truncated, base };
  }

  /** Convenience wrapper returning just the rendered snapshot text. */
  async function snapshot(options?: SnapshotOptions): Promise<string> {
    return (await captureSnapshot(options)).text;
  }

  /** Resolves a public ref to a Playwright `Locator`, failing immediately if stale, forged, reloaded, or gone. */
  async function resolve(publicRef: string): Promise<Locator> {
    return (await resolveEntry(publicRef)).locator;
  }

  async function dispose(): Promise<void> {
    refs.clear();
    const docs = [...frameDocs.values()];
    frameDocs.clear();
    await Promise.all(docs.map((d) => d.handle.dispose().catch(() => {})));
  }

  return { sessionId, snapshot, captureSnapshot, resolve, dispose };
}
export type RefRegistry = ReturnType<typeof createRefRegistry>;
