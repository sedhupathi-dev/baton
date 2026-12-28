import type { Covered, SinglePageCommand, Target } from "@baton/shared";
import { type Browser, type BrowserContext, chromium, type ElementHandle, type Locator, type Page } from "playwright-core";
import { matchesAnySite } from "../../secrets/sites.ts";
import { isAllowedAgentTabUrl, isHttpUrl } from "../agent-urls.ts";
import type { FromRunner, ToRunner } from "../protocol.ts";
import { refuseDirectRequests } from "./direct-requests.ts";
import { automationAt } from "./manual.ts";
import { assertKeyKeepsText, ToolForbiddenError, wholeNameTarget, withoutPageQuotes } from "./read-back.ts";
import { createRefRegistry, type RefRegistry, type SnapshotBase } from "./refs.ts";
import { NoPicture, takePicture } from "./screenshot.ts";
import { markSecretField } from "./secret-fields.ts";
import { findTab } from "./tabs.ts";

type ToolOpen = Extract<ToRunner, { type: "tool_open" }>;
type ToolRun = Extract<ToRunner, { type: "tool" }>;
type Send = (message: FromRunner) => Promise<void>;

const ACTION_TIMEOUT_MS = 10_000;
const ERROR_PAGE_TIMEOUT_MS = 2_000;
const LEFT_HTTP = "The tab went to a page that isn't http or https, which agent tokens cannot read or act on; use goto to leave it.";

/** Finds the element a command names: by role and name, label, text, or selector. */
export function locate(page: Page, t: Target): Locator {
  const exact = t.exact ?? false;
  let found: Locator;
  if (t.role !== undefined) {
    found = page.getByRole(t.role as Parameters<Page["getByRole"]>[0], { ...(t.name !== undefined ? { name: t.name } : {}), exact });
  } else if (t.label !== undefined) found = page.getByLabel(t.label, { exact });
  else if (t.text !== undefined) found = page.getByText(t.text, { exact });
  else found = page.locator(t.selector ?? "body");
  return t.nth !== undefined ? found.nth(t.nth) : found;
}

/** Resolves a `Target`, including `ref` (which fails immediately if stale or gone from the page). */
async function resolveTarget(page: Page, t: Target, refs: RefRegistry): Promise<Locator> {
  if (t.ref !== undefined) return refs.resolve(t.ref);
  return locate(page, t);
}

async function checkPasswordInput(handle: ElementHandle): Promise<void> {
  const info = await handle.evaluate((el) => {
    const node = el as { tagName?: string; type?: string; disabled?: boolean; readOnly?: boolean } | null;
    const tag = typeof node?.tagName === "string" ? node.tagName.toLowerCase() : "unknown";
    if (tag !== "input") return { ok: false as const, reason: `target is <${tag}>` };
    if (node?.type !== "password") return { ok: false as const, reason: `target is <input type="${String(node?.type ?? "")}">` };
    if (node.disabled || node.readOnly) return { ok: false as const, reason: "not_editable" };
    return { ok: true as const };
  });
  if (!info.ok) {
    if (info.reason === "not_editable") {
      throw new ToolForbiddenError("fillSecret target password field is not editable.");
    }
    throw new ToolForbiddenError(`fillSecret only fills <input type="password"> fields (${info.reason}).`);
  }
}

function assertFrameOriginAllowed(frameUrl: string, secretName: string, sites: readonly string[]): void {
  if (!frameUrl || !/^https?:\/\//i.test(frameUrl)) {
    throw new ToolForbiddenError(
      `secret "${secretName}" cannot be filled in a frame without an http(s) origin (${frameUrl || "unknown"}).`,
    );
  }
  if (!matchesAnySite(sites, frameUrl)) {
    throw new ToolForbiddenError(`secret "${secretName}" is not allowed on ${frameUrl}.`);
  }
}

/**
 * Verifies frame origin (from the browser, not page JS), password-field type, and editability all on one
 * ElementHandle, then fills on that same handle so a navigation in between invalidates the handle instead
 * of receiving the secret value.
 */
async function fillSecretOnHandle(handle: ElementHandle, secretName: string, value: string, sites: readonly string[]): Promise<void> {
  const frame = await handle.ownerFrame();
  if (!frame || frame.isDetached()) throw new Error("target element's frame is gone");
  assertFrameOriginAllowed(frame.url(), secretName, sites);
  await checkPasswordInput(handle);
  if (!(await handle.isEditable())) {
    throw new ToolForbiddenError("fillSecret target password field is not editable.");
  }
  // Focus first so any `focus` handler that flips type="password" to "text" or navigates runs before we type.
  await handle.focus();
  if (frame.isDetached()) throw new Error("target element's frame navigated away before typing");
  assertFrameOriginAllowed(frame.url(), secretName, sites);
  await checkPasswordInput(handle);
  if (!(await handle.isEditable())) {
    throw new ToolForbiddenError("fillSecret target password field is not editable.");
  }
  await markSecretField(handle);
  await handle.fill(value);
}

/** The value of an eval as JSON (what can't be serialized comes back as its text). */
function asJson(value: unknown): unknown {
  try {
    return JSON.parse(JSON.stringify(value ?? null));
  } catch {
    return String(value);
  }
}

type ListenerHost = {
  eventNames?: () => (string | symbol)[];
  rawListeners?: (name: string | symbol) => ((...args: unknown[]) => void)[];
  removeListener?: (name: string | symbol, fn: (...args: unknown[]) => void) => unknown;
};

/** Snapshots an EventEmitter's current listeners so any added during a command can be removed after. */
function snapshotListeners(target: unknown): Map<string | symbol, Set<(...args: unknown[]) => void>> {
  const emitter = target as ListenerHost;
  const saved = new Map<string | symbol, Set<(...args: unknown[]) => void>>();
  if (typeof emitter.eventNames !== "function" || typeof emitter.rawListeners !== "function") return saved;
  for (const name of emitter.eventNames()) {
    saved.set(name, new Set(emitter.rawListeners(name)));
  }
  return saved;
}

/** Removes any listeners added to `emitter` since `saved` was taken. */
function restoreListeners(target: unknown, saved: Map<string | symbol, Set<(...args: unknown[]) => void>>): void {
  const emitter = target as ListenerHost;
  if (
    typeof emitter.eventNames !== "function" ||
    typeof emitter.rawListeners !== "function" ||
    typeof emitter.removeListener !== "function"
  ) {
    return;
  }
  for (const name of emitter.eventNames()) {
    const before = saved.get(name);
    for (const fn of emitter.rawListeners(name)) {
      if (!before?.has(fn)) emitter.removeListener(name, fn);
    }
  }
}

const STICKY_METHODS = ["addInitScript", "exposeFunction", "exposeBinding"] as const;

/**
 * Temporarily shadows sticky methods (`addInitScript`, `exposeFunction`, `exposeBinding`) directly on the real
 * `page`/`context` instance (preserving object identity and `constructor.name`) so calling any of them marks the
 * session to exit cleanly after the command.
 */
function interceptStickyMethods(target: object, onSticky: () => void): () => void {
  const obj = target as Record<string, unknown>;
  const saved: Array<{ key: string; desc: PropertyDescriptor | undefined }> = [];
  for (const key of STICKY_METHODS) {
    const fn = obj[key];
    if (typeof fn !== "function") continue;
    saved.push({ key, desc: Object.getOwnPropertyDescriptor(obj, key) });
    Object.defineProperty(obj, key, {
      configurable: true,
      writable: true,
      enumerable: false,
      value(...args: unknown[]) {
        onSticky();
        return (fn as (...a: unknown[]) => unknown).apply(this, args);
      },
    });
  }
  return () => {
    for (const { key, desc } of saved) {
      if (desc) Object.defineProperty(obj, key, desc);
      else delete obj[key];
    }
  };
}

export type ToolSession = {
  run: (m: ToolRun) => Promise<void>;
  /** Confirms a snapshot command's result was delivered to the caller so it becomes the `changes` base. */
  ack: (id: string) => void;
  connectionLost: () => boolean;
  /** True when the session should exit after the current command (connection lost, or an init script was added). */
  shouldExit: () => boolean;
  close: () => Promise<void>;
};

/**
 * Connects to the profile's browser once and keeps the tab ready across page commands until the session is closed,
 * the browser disconnects, or the tab closes.
 */
export async function openToolSession(
  open: ToolOpen,
  send: Send,
  onLost: () => void,
  getSecret: (name: string) => Promise<string> = async (name) => {
    throw new Error(`secret "${name}" is not available in this session`);
  },
  /** The values this process was given so far, for pictures. */
  given: () => readonly string[] = () => [],
): Promise<ToolSession> {
  // Same download folder as the run's own connection (the setting is browser-wide; see main.ts).
  const browser: Browser = await chromium.connectOverCDP(`http://127.0.0.1:${open.cdpPort}`, { artifactsDir: open.downloadsDir });
  const existingContext = browser.contexts()[0];
  if (!existingContext) {
    await browser.close().catch(() => {});
    throw new Error("the browser has no default context");
  }
  const existingPage = await findTab(existingContext, open.targetId);
  if (!existingPage) {
    await browser.close().catch(() => {});
    throw new Error("the run's tab is gone (closed by hand?); park the run and resume it in a new tab");
  }
  const context: BrowserContext = existingContext;
  if (open.proxied) refuseDirectRequests(context);
  const page: Page = existingPage;

  const refs = createRefRegistry(page);
  /** Last snapshot actually shown to the caller per `(view, within)` key. */
  const shownBases = new Map<string, SnapshotBase>();
  /** Un-acked snapshot bases keyed by command id; promoted to `shownBases` only on `tool_ack`. */
  const pendingBases = new Map<string, SnapshotBase>();

  let closed = false;
  let dirty = false;
  const lost = () => {
    if (closed) return;
    closed = true;
    onLost();
  };
  browser.on("disconnected", lost);
  page.on("close", lost);

  const connectionLost = () => closed || !browser.isConnected() || page.isClosed();
  const shouldExit = () => dirty || connectionLost();

  const resetDefaults = () => {
    context.setDefaultTimeout(ACTION_TIMEOUT_MS);
    context.setDefaultNavigationTimeout(ACTION_TIMEOUT_MS);
    page.setDefaultTimeout(ACTION_TIMEOUT_MS);
    page.setDefaultNavigationTimeout(ACTION_TIMEOUT_MS);
  };

  async function run(m: ToolRun): Promise<void> {
    if (connectionLost()) throw new Error("the run's tab is gone (closed by hand?); park the run and resume it in a new tab");
    resetDefaults();
    const command: SinglePageCommand = m.command;
    if (m.httpOnly) {
      if (command.kind === "eval") throw new ToolForbiddenError("Running custom page scripts (eval) is not allowed for agent tokens.");
      if (command.kind === "action") throw new ToolForbiddenError("Running automation actions is not allowed for agent tokens.");
      if (command.kind === "goto") {
        // Allowed from any page, as the way out of one that can't be read (Chrome's own error page, for example).
        if (!isHttpUrl(command.url)) throw new ToolForbiddenError("Agent tokens can only navigate to http or https URLs.");
      } else if (!isAllowedAgentTabUrl(page.url())) {
        throw new ToolForbiddenError(
          "Agent tokens can only read or act on http, https, or about:blank pages; use goto to open one, or park the run for a person.",
        );
      }
    }
    let text: string | null = null;
    let value: unknown;
    let file: string | null = null;
    let covered: Covered | undefined;

    const isCustomCode = command.kind === "eval" || command.kind === "action";
    const pageListeners = isCustomCode ? snapshotListeners(page) : null;
    const contextListeners = isCustomCode ? snapshotListeners(context) : null;
    const restorePageSticky = isCustomCode ? interceptStickyMethods(page, () => (dirty = true)) : null;
    const restoreContextSticky = isCustomCode ? interceptStickyMethods(context, () => (dirty = true)) : null;
    const resolve = (t: Target) => resolveTarget(page, m.noReadBack ? wholeNameTarget(t) : t, refs);
    try {
      switch (command.kind) {
        case "snapshot": {
          const view = command.view ?? "full";
          const key = `${view}:${command.within ?? ""}`;
          const out = await refs.captureSnapshot(command, shownBases.get(key) ?? null);
          text = out.text;
          if (out.base) pendingBases.set(m.id, out.base);
          break;
        }
        case "screenshot": {
          const cover = { selectors: m.cover?.selectors ?? [], values: [...given(), ...(m.cover?.values ?? [])] };
          const picture = await takePicture(page, cover, { fullPage: command.fullPage, maxBytes: command.maxBytes }).catch(
            async (e: unknown) => {
              if (!(e instanceof NoPicture)) throw e;
              const at = new Date().toISOString();
              await send({ type: "log", line: { at, level: "warn", step: null, item: null, message: `no picture: ${e.message}` } });
              throw new NoPicture(`no picture: ${e.message}`);
            },
          );
          // The tab may have left http meanwhile: such a picture is never written.
          if (m.httpOnly && !isAllowedAgentTabUrl(page.url())) throw new ToolForbiddenError(LEFT_HTTP);
          await send({ type: "file", name: m.fileName, data: picture.data });
          file = m.fileName;
          covered = picture.covered;
          break;
        }
        case "click":
          await (await resolve(command.target)).click();
          break;
        case "fill":
          await (await resolve(command.target)).fill(command.value);
          break;
        case "fillSecret": {
          const payload = m.secretPayload;
          if (!payload || payload.sites.length === 0) {
            throw new ToolForbiddenError(`secret "${command.secret}" has no allowed sites; only scripts can use it`);
          }
          const locator = await resolve(command.target);
          const handle = await locator.elementHandle({ timeout: ACTION_TIMEOUT_MS });
          if (!handle) throw new Error("target element was not found");
          try {
            await fillSecretOnHandle(handle, command.secret, payload.value, payload.sites);
          } finally {
            await handle.dispose().catch(() => {});
          }
          break;
        }
        case "select":
          await (await resolve(command.target)).selectOption({ label: command.option });
          break;
        case "press": {
          if (m.noReadBack) {
            // Focus first, then look at what really has focus: a page can pass it on to another field.
            if (command.target) await (await resolve(command.target)).focus();
            await assertKeyKeepsText(page, command.key);
            await page.keyboard.press(command.key);
            break;
          }
          if (command.target) await (await resolve(command.target)).press(command.key);
          else await page.keyboard.press(command.key);
          break;
        }
        case "goto":
          await page.goto(command.url).catch(async (e: unknown) => {
            // Chrome opens its own error page a moment later, which would cut off the next `goto`: wait for it here.
            if (/net::ERR_(?!ABORTED)/.test(String(e))) {
              await page.waitForURL((url) => url.protocol === "chrome-error:", { timeout: ERROR_PAGE_TIMEOUT_MS }).catch(() => {});
            }
            throw e;
          });
          break;
        case "upload":
          await (await resolve(command.target)).setInputFiles(command.files);
          break;
        case "eval": {
          const AsyncFunction = Object.getPrototypeOf(async () => {}).constructor as new (
            ...args: string[]
          ) => (page: Page, context: BrowserContext) => Promise<unknown>;
          value = asJson(await new AsyncFunction("page", "context", command.code)(page, context));
          break;
        }
        case "action": {
          const automation = await automationAt(open.automationPath);
          const action = automation.actions?.[command.name];
          if (!action) {
            const names = Object.keys(automation.actions ?? {});
            throw new Error(
              `${automation.name} has no action "${command.name}"${names.length ? ` (actions: ${names.join(", ")})` : " (it has none)"}`,
            );
          }
          const items = automation.items ? automation.items(automation.input.parse(open.input)) : [undefined];
          const say = (level: "info" | "warn" | "error") => (message: string) =>
            void send({
              type: "log",
              line: { at: new Date().toISOString(), level, step: `action ${command.name}`, item: open.itemIndex, message },
            });
          await action.run({
            page,
            context,
            input: automation.input.parse(open.input),
            state: open.state,
            item: items[open.itemIndex],
            itemIndex: open.itemIndex,
            run: { id: open.runId, profile: open.profile },
            log: { info: say("info"), warn: say("warn"), error: say("error") },
            secret: getSecret,
          });
          break;
        }
      }
    } catch (e) {
      // Playwright's errors can quote the page, so they don't go out for a page the agent may not read.
      if (m.httpOnly && command.kind !== "goto" && !isAllowedAgentTabUrl(page.url())) throw new ToolForbiddenError(LEFT_HTTP);
      if (m.noReadBack && !(e instanceof ToolForbiddenError) && !(e instanceof NoPicture)) throw withoutPageQuotes(e);
      throw e;
    } finally {
      restorePageSticky?.();
      restoreContextSticky?.();
      if (pageListeners) restoreListeners(page, pageListeners);
      if (contextListeners) restoreListeners(context, contextListeners);
      if (isCustomCode && !connectionLost()) {
        await page.unrouteAll({ behavior: "ignoreErrors" }).catch(() => {});
        await context.unrouteAll({ behavior: "ignoreErrors" }).catch(() => {});
      }
      if (!connectionLost()) resetDefaults();
    }
    if (m.httpOnly && !isAllowedAgentTabUrl(page.url())) {
      throw new ToolForbiddenError(LEFT_HTTP);
    }
    await send({
      type: "tool_done",
      id: m.id,
      result: { url: page.url(), title: await page.title().catch(() => ""), text, value, file, ...(covered ? { covered } : {}) },
      ...(shouldExit() ? { closing: true } : {}),
    });
  }

  function ack(id: string): void {
    const base = pendingBases.get(id);
    if (base) shownBases.set(base.key, base);
    pendingBases.clear();
  }

  async function close(): Promise<void> {
    closed = true;
    shownBases.clear();
    pendingBases.clear();
    await refs.dispose().catch(() => {});
    await browser.close().catch(() => {});
  }

  return { run, ack, connectionLost, shouldExit, close };
}
