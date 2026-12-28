/**
 * The only place that takes pictures of a page. Secrets are covered with Playwright's `mask`: password fields,
 * fields filled by `fillSecret`, anything that shows a value this run was given, and `redactSelectors`. If any of
 * that fails or takes too long there's no picture: never a half-covered one.
 *
 * The values never go into the page: its scripts could listen in, and it may be a site they don't belong to. The page
 * hands out its text, the search happens here, and only the numbers of the elements to cover go back.
 */
import { randomBytes } from "node:crypto";
import type { Covered } from "@baton/shared";
import type { Frame, Page } from "playwright-core";
import { MIN_MASKABLE_SECRET_LENGTH, secretNeedles } from "../../secrets/mask.ts";
import { SECRET_FILLED_KEY } from "./secret-fields.ts";

/** What to cover besides password and `fillSecret` fields. */
export type Cover = { selectors: readonly string[]; values: readonly string[] };

export type PictureOptions = {
  fullPage?: boolean | undefined;
  /** A bigger picture is scaled down until it fits. */
  maxBytes?: number | undefined;
  /** How long finding and marking, the picture, and the second look may each take. */
  timeoutMs?: number | undefined;
};

export type Picture = { data: Uint8Array; covered: Covered };

/** Why there's no picture, in words that never quote the page. */
export class NoPicture extends Error {
  constructor(reason: string) {
    super(reason);
    this.name = "NoPicture";
  }
}

const STEP_TIMEOUT_MS = 5_000;
/** A child frame that doesn't answer this fast is covered whole instead. */
const FRAME_TIMEOUT_MS = 2_000;

/** Whitespace and invisible characters don't show as such, so they don't count when looking for a value. */
const INVISIBLE = "[\\s\\u00ad\\u200b-\\u200d\\u2060\\ufeff]+";

export function coverNeedles(values: readonly string[]): string[] {
  const invisible = new RegExp(INVISIBLE, "g");
  const needles = values.flatMap((v) => secretNeedles(v)).map((n) => n.replace(invisible, ""));
  return [...new Set(needles.filter((n) => n.length >= MIN_MASKABLE_SECRET_LENGTH))];
}

/** One step of a walk through a frame: text, an element that starts (its number), or one that ends. */
type Token = string | number;
const END = -1;
/** Ends a shadow root: its text isn't part of the text around it. */
const END_APART = -2;

type Seen = {
  tokens: Token[];
  /** What an element shows that isn't in its nodes: a field's value, a select's options, an image's text. */
  texts: [number, string[]][];
  password: number[];
  selectors: number[];
  /** The frame has another page than the one that was marked. */
  replaced: boolean;
};

type Target = [element: number, kind: "password" | "values" | "selectors"];

// Structural DOM shapes for code that runs inside the page (the server's tsconfig has no `dom` lib).
type Rect = { left: number; right: number; top: number; bottom: number; width: number; height: number };
type El = {
  nodeType: number;
  nodeValue: string | null;
  childNodes: Iterable<El>;
  localName: string;
  type?: string;
  value?: string;
  placeholder?: string;
  alt?: string;
  options?: Iterable<{ text: string; value: string; label: string }>;
  shadowRoot?: El | null;
  parentElement: El | null;
  getRootNode: () => { host?: El };
  getBoundingClientRect: () => Rect;
  setAttribute: (name: string, value: string) => void;
  hasAttribute: (name: string) => boolean;
  removeAttribute: (name: string) => void;
  querySelectorAll: (selector: string) => Iterable<El>;
  [key: symbol]: unknown;
};
/** What a picture keeps in the page: every element of the last walk, and those that were marked. */
type Kept = { all: El[]; marked: El[] };
type PageGlobal = {
  document: El & { documentElement: El; createRange: () => { selectNodeContents: (n: El) => void; getBoundingClientRect: () => Rect } };
  getComputedStyle: (el: El) => { overflowX: string; overflowY: string };
  [key: symbol]: unknown;
};

/** Runs inside a frame: what it shows, for `findTargets`. Self-contained. */
function read({
  name,
  filledKey,
  mark,
  end,
  endApart,
}: {
  name: string;
  filledKey: string;
  mark: boolean;
  end: number;
  endApart: number;
}): Seen {
  const page = globalThis as unknown as PageGlobal;
  const key = Symbol.for(name);
  const filled = Symbol.for(filledKey);
  const before = page[key] as Kept | undefined;
  const all: El[] = [];
  // What was marked is kept, so it can be unmarked even after the page took it out of the document.
  page[key] = { all, marked: before?.marked ?? [] };
  const seen: Seen = { tokens: [], texts: [], password: [], selectors: [], replaced: !mark && !before };
  const { tokens } = seen;

  const nodes = (list: Iterable<El>) => {
    for (const node of list) {
      if (node.nodeType === 3) tokens.push(node.nodeValue ?? "");
      else if (node.nodeType === 1) visit(node);
    }
  };
  const visit = (el: El): void => {
    const tag = el.localName;
    if (tag === "script" || tag === "style" || tag === "noscript" || tag === "template" || tag === "head") return;
    const i = all.length;
    all.push(el);
    if (el[key] === true) seen.selectors.push(i);
    if (tag === "input" && (el.type === "password" || el[filled] === true)) seen.password.push(i);
    if (tag === "input" || tag === "textarea") {
      seen.texts.push([i, [el.value, el.placeholder, el.alt].filter((v) => typeof v === "string")]);
      return;
    }
    if (tag === "select") {
      seen.texts.push([i, [...(el.options ?? [])].flatMap((o) => [o.text, o.label, o.value])]);
      return;
    }
    if (tag === "img" && el.alt) seen.texts.push([i, [el.alt]]);
    if (el.shadowRoot) {
      tokens.push(i);
      nodes(el.shadowRoot.childNodes);
      tokens.push(endApart);
    }
    tokens.push(i);
    nodes(el.childNodes);
    tokens.push(end);
  };
  if (page.document.documentElement) visit(page.document.documentElement);
  return seen;
}

/** What to cover of what a frame shows. A value is covered at the innermost element that has all of it. */
export function findTargets(seen: Seen, needles: readonly string[]): Target[] {
  const spaces = new RegExp(INVISIBLE, "g");
  const strip = (s: string) => s.replace(spaces, "");
  const targets: Target[] = [...seen.password.map((i): Target => [i, "password"]), ...seen.selectors.map((i): Target => [i, "selectors"])];
  if (needles.length === 0) return targets;
  for (const [i, texts] of seen.texts) {
    if (texts.map(strip).some((text) => needles.some((n) => text.includes(n)))) targets.push([i, "values"]);
  }
  type Open = { element: number; text: string; children: [from: number, to: number][] };
  const open: Open[] = [];
  for (const token of seen.tokens) {
    const top = open.at(-1);
    if (typeof token === "string") {
      if (top) top.text += strip(token);
      continue;
    }
    if (token >= 0) {
      open.push({ element: token, text: "", children: [] });
      continue;
    }
    const done = open.pop();
    if (!done) continue;
    const { text, children, element } = done;
    const spans = needles.some((n) => {
      for (let i = text.indexOf(n); i >= 0; i = text.indexOf(n, i + 1)) {
        if (!children.some(([from, to]) => from <= i && i + n.length <= to)) return true;
      }
      return false;
    });
    if (spans) targets.push([element, "values"]);
    const around = open.at(-1);
    if (token === END && around) {
      const from = around.text.length;
      around.text += text;
      around.children.push([from, around.text.length]);
    }
  }
  return targets;
}

/** Runs inside a frame: marks the targets, or counts those that aren't marked. Self-contained. */
function settle({ name, targets, mark }: { name: string; targets: Target[]; mark: boolean }): number {
  const page = globalThis as unknown as PageGlobal;
  const kept = page[Symbol.for(name)] as Kept | undefined;
  if (!kept) throw new Error("the page was replaced");

  // Text that doesn't fit its element shows outside of its box, and an element without a box covers nothing.
  const boxOf = (start: El, text: boolean): El => {
    let el = start;
    for (;;) {
      const own = el.getBoundingClientRect();
      const range = page.document.createRange();
      range.selectNodeContents(el);
      const inner = range.getBoundingClientRect();
      if (inner.width === 0 || inner.height === 0) return el;
      const noBox = own.width === 0 && own.height === 0;
      if (!noBox) {
        if (!text) return el;
        const style = page.getComputedStyle(el);
        const spillsX = style.overflowX === "visible" && (inner.left < own.left - 1 || inner.right > own.right + 1);
        const spillsY = style.overflowY === "visible" && (inner.top < own.top - 4 || inner.bottom > own.bottom + 4);
        if (!spillsX && !spillsY) return el;
      }
      const up: El | undefined = el.parentElement ?? el.getRootNode().host;
      if (!up) return el;
      el = up;
    }
  };

  let missing = 0;
  for (const [i, kind] of targets) {
    const el = kept.all[i];
    if (!el) throw new Error("the page was replaced");
    const box = boxOf(el, kind === "values");
    if (mark) {
      box.setAttribute(name, "");
      kept.marked.push(box);
    } else if (!box.hasAttribute(name)) missing++;
  }
  return missing;
}

/** Runs inside a frame: takes every trace of this picture's marks out again. Self-contained. */
function clean(name: string): void {
  const page = globalThis as unknown as PageGlobal;
  const key = Symbol.for(name);
  for (const el of (page[key] as Kept | undefined)?.marked ?? []) el.removeAttribute(name);
  delete page[key];
  const walk = (root: El) => {
    for (const el of root.querySelectorAll("*")) {
      el.removeAttribute(name);
      delete el[key];
      if (el.shadowRoot) walk(el.shadowRoot);
    }
  };
  walk(page.document);
}

/** `work`'s result, or a `NoPicture` once `ms` have passed. The work itself can't be cancelled. */
async function within<T>(work: Promise<T>, ms: number, what: string): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const late = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new NoPicture(`${what} took longer than ${ms / 1000} s`)), ms);
  });
  work.catch(() => {});
  try {
    return await Promise.race([work, late]);
  } finally {
    clearTimeout(timer);
  }
}

/** Marks (or checks) the whole tab. Returns the frames that were looked into, and what was found. */
async function look(page: Page, cover: Cover, name: string, mark: boolean, over: () => boolean) {
  const stopIfOver = () => {
    if (over()) throw new NoPicture("finding what to cover was given up");
  };
  const needles = coverNeedles(cover.values);
  const total = { password: 0, values: 0, selectors: 0, frames: 0, missing: 0 };
  const frames: Frame[] = [];
  const main = page.mainFrame();

  /** Covers a frame that can't be looked into: its element in the page around it. */
  async function coverFrame(frame: Frame): Promise<void> {
    try {
      const element = await within(frame.frameElement(), FRAME_TIMEOUT_MS, "covering a frame");
      const was = await within(
        element.evaluate(
          (node, { name, mark }) => {
            const el = node as unknown as El;
            const had = el.hasAttribute(name);
            if (mark) el.setAttribute(name, "");
            return had;
          },
          { name, mark },
        ),
        FRAME_TIMEOUT_MS,
        "covering a frame",
      );
      total.frames++;
      if (!mark && !was) total.missing++;
    } catch {
      if (!frame.isDetached()) throw new NoPicture("a frame couldn't be looked into or covered");
    }
  }

  for (const frame of page.frames()) {
    if (frame.isDetached()) continue;
    try {
      const lookInto = async () => {
        for (const selector of cover.selectors) {
          stopIfOver();
          try {
            await frame.locator(`css=${selector}`).evaluateAll((els, name) => {
              for (const el of els) (el as unknown as El)[Symbol.for(name)] = true;
            }, name);
          } catch (e) {
            if (/while parsing|is not a valid selector|Unexpected token|Unsupported token/i.test(String(e))) {
              throw new NoPicture(`redactSelectors: "${selector}" isn't a valid CSS selector`);
            }
            throw e;
          }
        }
        stopIfOver();
        const seen = await frame.evaluate(read, { name, filledKey: SECRET_FILLED_KEY, mark, end: END, endApart: END_APART });
        stopIfOver();
        const targets = findTargets(seen, needles);
        const missing = targets.length > 0 ? await frame.evaluate(settle, { name, targets, mark }) : 0;
        return { targets, missing: missing + (seen.replaced && frame === main ? 1 : 0) };
      };
      const found = await (frame === main ? lookInto() : within(lookInto(), FRAME_TIMEOUT_MS, "looking into a frame"));
      for (const [, kind] of found.targets) total[kind]++;
      total.missing += found.missing;
      frames.push(frame);
    } catch (e) {
      if (e instanceof NoPicture && e.message.startsWith("redactSelectors")) throw e;
      if (frame.isDetached()) continue;
      if (frame === main) throw new NoPicture("the page couldn't be looked into");
      await coverFrame(frame);
    }
  }
  return { frames, total };
}

/** Runs in a world of its own, so the page can't get at the picture. Self-contained. */
async function shrink(base64: string, scale: number): Promise<string> {
  const g = globalThis as unknown as {
    createImageBitmap: (b: Blob) => Promise<{ width: number; height: number }>;
    OffscreenCanvas: new (
      w: number,
      h: number,
    ) => {
      getContext: (kind: "2d") => { drawImage: (image: unknown, x: number, y: number, w: number, h: number) => void };
      convertToBlob: (o: { type: string }) => Promise<Blob>;
    };
  };
  const bytes = Uint8Array.from(atob(base64), (c) => c.charCodeAt(0));
  const image = await g.createImageBitmap(new Blob([bytes], { type: "image/png" }));
  const width = Math.max(1, Math.round(image.width * scale));
  const height = Math.max(1, Math.round(image.height * scale));
  const canvas = new g.OffscreenCanvas(width, height);
  canvas.getContext("2d").drawImage(image, 0, 0, width, height);
  const out = new Uint8Array(await (await canvas.convertToBlob({ type: "image/png" })).arrayBuffer());
  let text = "";
  for (let i = 0; i < out.length; i += 32_768) text += String.fromCharCode(...out.subarray(i, i + 32_768));
  return btoa(text);
}

async function fit(page: Page, data: Buffer, maxBytes: number): Promise<Buffer> {
  if (data.length <= maxBytes) return data;
  const cdp = await page.context().newCDPSession(page);
  try {
    const { frameTree } = await cdp.send("Page.getFrameTree");
    const world = await cdp.send("Page.createIsolatedWorld", { frameId: frameTree.frame.id, worldName: "baton-picture" });
    let scale = 1;
    let out = data;
    while (out.length > maxBytes && scale > 0.05) {
      scale *= Math.min(0.9, Math.sqrt(maxBytes / out.length));
      const { result, exceptionDetails } = await cdp.send("Runtime.evaluate", {
        expression: `(${shrink.toString()})(${JSON.stringify(data.toString("base64"))}, ${scale})`,
        contextId: world.executionContextId,
        awaitPromise: true,
        returnByValue: true,
      });
      if (exceptionDetails || typeof result.value !== "string") throw new NoPicture("the picture couldn't be made smaller");
      out = Buffer.from(result.value, "base64");
    }
    if (out.length > maxBytes) throw new NoPicture("the picture couldn't be made small enough");
    return out;
  } finally {
    await cdp.detach().catch(() => {});
  }
}

/** A picture of the tab with everything secret covered, or a `NoPicture`. */
export async function takePicture(page: Page, cover: Cover, options: PictureOptions = {}): Promise<Picture> {
  const ms = options.timeoutMs ?? STEP_TIMEOUT_MS;
  const name = `data-baton-cover-${randomBytes(8).toString("hex")}`;
  let over = false;
  const isOver = () => over;
  try {
    const before = await within(look(page, cover, name, true, isOver), ms, "finding what to cover");
    const shot = await page
      .screenshot({
        type: "png",
        fullPage: options.fullPage ?? false,
        mask: before.frames.map((f) => f.locator(`css=[${name}]`)),
        timeout: ms,
      })
      .catch(() => {
        throw new NoPicture("taking the picture failed or took too long");
      });
    // The page may have changed meanwhile: anything new that needs covering may be in the picture uncovered.
    const after = await within(look(page, cover, name, false, isOver), ms, "checking the picture");
    if (after.total.missing > 0) throw new NoPicture("the page changed while the picture was taken");
    const data = options.maxBytes === undefined ? shot : await within(fit(page, shot, options.maxBytes), ms, "making the picture smaller");
    const { password, values, selectors, frames } = before.total;
    return { data, covered: { password, values, selectors, frames } };
  } catch (e) {
    throw e instanceof NoPicture ? e : new NoPicture("finding what to cover failed");
  } finally {
    over = true;
    // A page that hangs gets the clean-up when it answers again.
    await within(Promise.all(page.frames().map((f) => f.evaluate(clean, name).catch(() => {}))), ms, "cleaning up").catch(() => {});
  }
}
