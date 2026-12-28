import type { ElementHandle, Page } from "playwright-core";
import { SECRET_MASK } from "../../secrets/mask.ts";
import type { AriaSnapshotNode } from "./snapshot.ts";

/** Non-configurable symbol property set on DOM elements filled via `fillSecret` so the mark survives across claims in the same document. */
export const SECRET_FILLED_KEY = "__baton_secret_filled__";

/** Marks an element handle as containing a filled secret for the lifetime of its Document. */
export async function markSecretField(handle: ElementHandle): Promise<void> {
  await handle.evaluate((el, key) => {
    const sym = Symbol.for(key);
    if ((el as unknown as Record<symbol, unknown>)[sym] === true) return;
    Object.defineProperty(el, sym, {
      value: true,
      configurable: false,
      writable: false,
      enumerable: false,
    });
  }, SECRET_FILLED_KEY);
}

/** True when `handle` is marked as a secret-filled element. */
async function isMarkedSecretField(handle: ElementHandle): Promise<boolean> {
  return handle
    .evaluate((el, key) => (el as unknown as Record<symbol, unknown>)[Symbol.for(key)] === true, SECRET_FILLED_KEY)
    .catch(() => false);
}

/** Structural DOM shapes for code evaluated inside browser frames (server tsconfig omits `dom` lib). */
type DomElement = {
  shadowRoot?: DomRoot | null;
  [key: symbol]: unknown;
};
type DomRoot = {
  querySelectorAll: (selector: string) => Iterable<DomElement>;
};

/** Fast check: true when any frame in `page` contains at least one marked secret-filled `<input>` element. */
async function hasAnyMarkedSecretField(page: Page): Promise<boolean> {
  if (typeof page.frames !== "function") return false;
  for (const frame of page.frames()) {
    if (frame.isDetached()) continue;
    const found = await frame
      .evaluate((key) => {
        const sym = Symbol.for(key);
        const doc = (globalThis as { document?: DomRoot }).document;
        if (!doc) return false;
        const walk = (root: DomRoot): boolean => {
          for (const input of root.querySelectorAll("input")) {
            if (input[sym] === true) return true;
          }
          for (const el of root.querySelectorAll("*")) {
            if (el.shadowRoot && walk(el.shadowRoot)) return true;
          }
          return false;
        };
        return walk(doc);
      }, SECRET_FILLED_KEY)
      .catch(() => false);
    if (found) return true;
  }
  return false;
}

/**
 * Replaces the displayed value of every secret-filled element in an `ariaSnapshotJSON` tree with `[secret]`,
 * even if the site toggled "show password" or characters were modified.
 */
export async function maskSecretFieldsInAriaTree(page: Page, nodes: AriaSnapshotNode[]): Promise<void> {
  if (!(await hasAnyMarkedSecretField(page))) return;

  const visit = async (list: AriaSnapshotNode[]): Promise<void> => {
    for (const node of list) {
      if (node.ref && (node.role === "textbox" || node.role === "searchbox" || node.role === "combobox" || node.text !== undefined)) {
        const el = await page
          .getByRef(node.ref)
          .elementHandle({ timeout: 250 })
          .catch(() => null);
        if (el) {
          try {
            if (await isMarkedSecretField(el)) {
              node.text = SECRET_MASK;
              if (node.children) node.children = [];
              continue;
            }
          } finally {
            await el.dispose().catch(() => {});
          }
        }
      }
      if (node.children && node.children.length > 0) {
        await visit(node.children);
      }
    }
  };
  await visit(nodes);
}
