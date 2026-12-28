import { randomUUID } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import { basename, join } from "node:path";
import { type LiveControl, type LiveMessage, MAX_UPLOAD_BYTES, type Tab, type ViewerMessage } from "@baton/shared";
import type { Protocol } from "devtools-protocol";
import { z } from "zod";
import type { DownloadWatch } from "../browser/downloads.ts";
import type { CdpConnection } from "./cdp.ts";
import { controlOf, refusal, type TabOwner, type ViewerIdentity } from "./control.ts";
import { keyParams, mouseParams, nextButtons, normalizeUrl, wheelParams } from "./input.ts";
import { AT_REST, addressOf, arrived, type PageLoad, settled, started } from "./loading.ts";
import {
  addOpened,
  controlledBy,
  ELSEWHERE,
  failure,
  heldOnly,
  inReach,
  mayVisit,
  onWeb,
  openedBy,
  outgoing,
  ownsDownload,
  type Reach,
  type ReachTab,
  type RunMemory,
  refused,
  runMemory,
  type Situation,
} from "./reach.ts";
import { readSelection as readPageSelection } from "./selection.ts";

/** One person watching: who they are (for control), and how the session reaches them. */
export type Viewer = ViewerIdentity & {
  /** Told when this viewer gets or loses control of the tabs no run owns. */
  controls?: (has: boolean) => void;
  /** The claims their page holds; updated by the page. */
  claims: Set<string>;
  /** What of the browser they may see and touch (see live/reach.ts). */
  reach: Reach;
  /** Why their claim no longer holds, or null while it does. Unset for a viewer who needs none. */
  lost?: () => Promise<string | null>;
  send: (message: LiveMessage) => void;
  /** Resolves once the frame has been handed to the network, so slow viewers slow the frame rate down. */
  sendFrame: (jpeg: Buffer) => Promise<void>;
  close: (reason: string) => void;
};

export type LiveSessionDeps = {
  cdp: CdpConnection;
  /** Where files chosen for the page's file picker are written before they're handed to it. */
  uploadDir: string;
  /** Browser-level download events from the browser manager's persistent CDP connection. */
  downloadWatch?: DownloadWatch;
  /** Called once when the last viewer left or the browser went away. */
  onEnd: () => void;
  onError?: (context: string, error: unknown) => void;
  /** The run that owns a tab, if any: its script or its holder controls it (see live/control.ts). */
  ownerOf?: (targetId: string) => Promise<TabOwner | null>;
  /** How often each viewer's control state is checked again (runs start, stop and change hands meanwhile). */
  controlEveryMs?: number;
  /** How long later input waits for a step before earlier input (see `prepare`). */
  stepTimeoutMs?: number;
  /** Outlives the session: which tabs and downloads belong to which run. */
  memory?: RunMemory;
};

type Dialog = NonNullable<Extract<LiveMessage, { type: "dialog" }>["dialog"]>;
type SelectState = NonNullable<Extract<LiveMessage, { type: "select" }>["select"]>;

const SelectResult = z
  .strictObject({ options: z.array(z.strictObject({ label: z.string(), disabled: z.boolean() })), selected: z.int() })
  .nullable();
/** Reads the focused native <select> (its popup isn't in the screencast). Runs in an isolated world. */
const READ_FOCUSED_SELECT = `(() => {
  const el = document.activeElement;
  if (!(el instanceof HTMLSelectElement) || el.multiple) return null;
  return { options: [...el.options].map((o) => ({ label: o.label || o.text, disabled: o.disabled })), selected: el.selectedIndex };
})()`;

/** An empty picture (a tiny white JPEG), for a viewer who may not see the tab in front. */
const NOTHING = Buffer.from(
  "/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDAFA3PEY8MlBGQUZaVVBfeMiCeG5uePWvuZHI////////////////////////////////////////////////////2wBDAVVaWnhpeOuCguv/////////////////////////////////////////////////////////////////////////wAARCAAIAAgDASIAAhEBAxEB/8QAFQABAQAAAAAAAAAAAAAAAAAAAAT/xAAUEAEAAAAAAAAAAAAAAAAAAAAA/8QAFAEBAAAAAAAAAAAAAAAAAAAAAP/EABQRAQAAAAAAAAAAAAAAAAAAAAD/2gAMAwEAAhEDEQA/ALQAf//Z",
  "base64",
);

const SCREENCAST: Protocol.Page.StartScreencastRequest = { format: "jpeg", quality: 70, everyNthFrame: 1, maxWidth: 1920, maxHeight: 1080 };

/**
 * The live view of one browser: follows its active tab, streams that tab's screencast to every viewer, and turns
 * viewer input into trusted browser input. Native browser UI the picture can't show (dialogs, the file picker,
 * native select popups) is reported to viewers and answered through CDP.
 */
export function liveSession({
  cdp,
  uploadDir,
  downloadWatch,
  onEnd,
  onError = () => {},
  ownerOf = async () => null,
  controlEveryMs = 2000,
  stepTimeoutMs = 3000,
  memory = runMemory(),
}: LiveSessionDeps) {
  const viewers = new Set<Viewer>();
  /** The viewer in control of tabs no run owns (manual browsing); null = whoever acts first. */
  let manual: Viewer | null = null;
  function setManual(next: Viewer | null): void {
    if (next === manual) return;
    manual?.controls?.(false);
    manual = next;
    manual?.controls?.(true);
  }
  const lastControl = new Map<Viewer, string>();
  const tabs = new Map<string, ReachTab & { title: string }>();
  /** Whether the tab in front was in reach, as each viewer was last told. */
  const inFront = new Map<Viewer, boolean>();
  let activeTarget: string | null = null;
  let sessionId: string | null = null;
  let screen: { width: number; height: number } | null = null;
  let page: PageLoad = AT_REST;
  let dialog: Dialog | null = null;
  let chooser: { backendNodeId: number; multiple: boolean } | null = null;
  let select: SelectState | null = null;
  let buttons = 0;
  let ended = false;
  /** Viewers on their way in: the session doesn't end under them. */
  let joining = 0;
  const unsubscribe: (() => void)[] = [];

  const membersOf = (reach: Reach): Set<string> => (reach.kind === "run" ? memory.members(reach.run) : new Set());
  const mayTouch = (v: Viewer, id: string | null) => inReach(v.reach, id, id ? tabs.get(id) : undefined, membersOf(v.reach));
  const situation = (v: Viewer): Situation => ({
    front: mayTouch(v, activeTarget),
    tab: (id) => mayTouch(v, id),
    runTab: v.reach.kind === "run" ? (memory.runTab.get(v.reach.run) ?? null) : null,
  });
  /** The tab list each viewer was last sent. */
  const lastTabs = new WeakMap<Viewer, string>();
  /** The one way a message reaches a viewer. */
  function tell(v: Viewer, m: LiveMessage): void {
    const view = {
      front: mayTouch(v, activeTarget),
      tab: (id: string) => mayTouch(v, id),
      download: (id: string) => ownsDownload(v.reach, memory.downloads.get(id)),
      runTab: situation(v).runTab,
    };
    const out = outgoing(v.reach, view, m);
    if (!out) return;
    // The same list again says nothing, and would tell a run's holder that a tab that isn't theirs did something.
    if (out.type === "tabs") {
      const list = JSON.stringify(out.tabs);
      if (lastTabs.get(v) === list) return;
      lastTabs.set(v, list);
    }
    v.send(out);
  }
  const broadcast = (m: LiveMessage) => {
    for (const v of viewers) tell(v, m);
  };
  const tabList = (): Tab[] => [...tabs].map(([id, t]) => ({ id, title: t.title, url: t.url, active: id === activeTarget }));
  /** The tab in front as it is now. */
  function sendState(v: Viewer): void {
    if (screen) tell(v, { type: "screen", ...screen });
    tell(v, { type: "tabs", tabs: tabList() });
    tell(v, { type: "page", ...page });
    tell(v, { type: "dialog", dialog });
    tell(v, { type: "fileChooser", chooser: chooser ? { multiple: chooser.multiple } : null });
    tell(v, { type: "select", select });
  }
  /** Takes away what was shown: the tab in front isn't theirs. */
  function sendElsewhere(v: Viewer): void {
    lastControl.delete(v);
    tell(v, { type: "elsewhere", message: ELSEWHERE });
    tell(v, { type: "page", ...AT_REST });
    tell(v, { type: "dialog", dialog: null });
    tell(v, { type: "fileChooser", chooser: null });
    tell(v, { type: "select", select: null });
    tell(v, { type: "tabs", tabs: tabList() });
    void v.sendFrame(NOTHING).catch(() => {});
  }
  /** After anything that can bring the tab in front into or out of someone's reach. */
  function announce(): void {
    for (const v of viewers) {
      const front = mayTouch(v, activeTarget);
      if (front === inFront.get(v)) continue;
      if (!front) sendElsewhere(v);
      else if (sessionId) {
        sendState(v);
        void send(snapshotFor(v), "sending a picture");
        void refreshControl();
      } else continue; // not attached yet: announced once it is
      inFront.set(v, front);
    }
  }
  /** Remembers where the tab in front is going, if that's somewhere not everyone may see. */
  function heading(url: string | undefined): void {
    const tab = activeTarget ? tabs.get(activeTarget) : undefined;
    if (!tab || (url !== undefined && onWeb(url))) return;
    if (tab.goingUrl === url) return;
    tabs.set(activeTarget as string, { ...tab, goingUrl: url });
    announce();
  }
  function setPage(next: PageLoad): void {
    if (next.loading === page.loading && next.goingTo === page.goingTo && next.failed === page.failed) return;
    page = next;
    broadcast({ type: "page", ...page });
  }
  const send = <T>(p: Promise<T>, context: string) => p.catch((e: unknown) => onError(context, e));

  /** Switches tabs one at a time, so a page opening a tab and a viewer clicking a tab can't interleave. */
  let switching: Promise<void> = Promise.resolve();
  function attach(targetId: string): Promise<void> {
    const next = switching.then(() => attachNow(targetId));
    switching = next.catch(() => {});
    return next;
  }
  /** Tabs baton opened itself (it switches to those directly). */
  const ownTabs = new Set<string>();

  async function attachNow(targetId: string): Promise<void> {
    if (targetId === activeTarget && sessionId) return;
    if (!tabs.has(targetId)) return; // closed meanwhile
    if (sessionId) {
      const old = sessionId;
      sessionId = null;
      await cdp.send("Page.stopScreencast", undefined, old).catch(() => {});
      await cdp.send("Target.detachFromTarget", { sessionId: old }).catch(() => {});
    }
    activeTarget = targetId;
    page = AT_REST;
    dialog = null;
    chooser = null;
    select = null;
    announce();
    // Chrome doesn't answer for a tab in the background, and every later switch would wait for it.
    await cdp.send("Target.activateTarget", { targetId }).catch(() => {});
    const { sessionId: sid } = await cdp.send("Target.attachToTarget", { targetId, flatten: true });
    sessionId = sid;
    await cdp.send("Page.enable", undefined, sid);
    // Events only tell about pages from now on; this one may already be an error page.
    const { frameTree } = await cdp.send("Page.getFrameTree", undefined, sid);
    if (!page.loading) page = arrived(page, frameTree.frame);
    await cdp.send("Page.setInterceptFileChooserDialog", { enabled: true }, sid);
    const metrics = await cdp.send("Page.getLayoutMetrics", undefined, sid);
    screen = { width: metrics.cssVisualViewport.clientWidth, height: metrics.cssVisualViewport.clientHeight };
    broadcast({ type: "screen", ...screen });
    broadcast({ type: "tabs", tabs: tabList() });
    broadcast({ type: "page", ...page });
    broadcast({ type: "dialog", dialog: null });
    broadcast({ type: "fileChooser", chooser: null });
    broadcast({ type: "select", select: null });
    await cdp.send("Page.startScreencast", SCREENCAST, sid);
    announce();
    await refreshControl();
  }

  /** A still picture for someone who just joined (the screencast only sends changes). */
  async function snapshotFor(v: Viewer): Promise<void> {
    const sid = sessionId;
    if (!sid || !mayTouch(v, activeTarget)) return;
    const shot = await cdp.send("Page.captureScreenshot", { format: "jpeg", quality: 70 }, sid);
    // Another tab may have come to the front while it was taken.
    if (sid !== sessionId || !viewers.has(v) || !mayTouch(v, activeTarget)) return;
    await v.sendFrame(Buffer.from(shot.data, "base64"));
  }

  /** Throws when the look-up fails: "unknown" must never count as "no run owns this tab". */
  async function controlFor(v: Viewer, target = activeTarget): Promise<LiveControl> {
    const runTab = v.reach.kind === "run" ? memory.runTab.get(v.reach.run) : undefined;
    const decides = controlledBy(v.reach, target, runTab, mayTouch(v, target));
    const owner = decides ? await ownerOf(decides) : null;
    return heldOnly(v.reach, controlOf(owner, v, manual));
  }

  /** Why this viewer's claim no longer holds, or null while it does (or they need none). */
  async function whyLost(v: Viewer): Promise<string | null> {
    if (!v.lost) return null;
    return v.lost().catch((e: unknown) => {
      onError("checking a viewer's claim", e);
      return "couldn't check your claim on the run";
    });
  }

  /** Ends the view of someone whose claim is gone. True when it did. */
  async function dismissLost(v: Viewer): Promise<boolean> {
    const reason = await whyLost(v);
    if (reason === null) return false;
    if (viewers.has(v)) {
      v.send({ type: "closed", reason });
      v.close(reason);
      removeViewer(v);
    }
    return true;
  }

  /** Tells each viewer who controls the tab shown, when that changed for them. A failed look-up is tried again later. */
  async function refreshControl(force = false): Promise<void> {
    for (const v of viewers) {
      if (v.lost && (await dismissLost(v))) continue;
      if (!mayTouch(v, activeTarget)) continue;
      const control = await controlFor(v).catch((e: unknown) => onError("checking who controls the tab", e));
      if (!control) continue;
      const key = JSON.stringify(control);
      if (!force && lastControl.get(v) === key) continue;
      lastControl.set(v, key);
      tell(v, { type: "control", control });
    }
  }
  /**
   * Chrome says nothing when a title changes after its page has committed (the `<title>` that hasn't been read yet, a
   * script that renames the page), so the list would keep the address or the old title: ask.
   */
  let readingTitles = false;
  async function refreshTitles(): Promise<void> {
    // A browser that's slow to answer isn't asked again meanwhile.
    if (readingTitles) return;
    readingTitles = true;
    try {
      const asked = new Map(tabs);
      const { targetInfos } = await cdp.send("Target.getTargets", undefined);
      let changed = false;
      for (const t of targetInfos) {
        const tab = tabs.get(t.targetId);
        // An entry that changed while the browser was asked is newer than the answer. And only of the page the list
        // shows: the title of another address isn't this entry's (yet).
        if (!tab || tab !== asked.get(t.targetId) || tab.title === t.title || tab.url !== t.url) continue;
        tabs.set(t.targetId, { ...tab, title: t.title });
        changed = true;
      }
      if (changed) broadcast({ type: "tabs", tabs: tabList() });
    } finally {
      readingTitles = false;
    }
  }
  const controlTimer = setInterval(() => {
    void refreshControl();
    void send(refreshTitles(), "reading the tabs' titles");
  }, controlEveryMs);
  controlTimer.unref?.();

  function end(reason: string): void {
    if (ended) return;
    ended = true;
    clearInterval(controlTimer);
    for (const u of unsubscribe) u();
    for (const v of viewers) {
      v.send({ type: "closed", reason });
      v.close(reason);
    }
    viewers.clear();
    onEnd();
  }

  async function readSelect(): Promise<void> {
    if (!sessionId) return;
    const sid = sessionId;
    const { frameTree } = await cdp.send("Page.getFrameTree", undefined, sid);
    const { executionContextId } = await cdp.send(
      "Page.createIsolatedWorld",
      { frameId: frameTree.frame.id, worldName: "baton-live" },
      sid,
    );
    if (sid !== sessionId) return;
    const { result } = await cdp.send(
      "Runtime.evaluate",
      { expression: READ_FOCUSED_SELECT, contextId: executionContextId, returnByValue: true },
      sid,
    );
    if (sid !== sessionId) return;
    const parsed = SelectResult.safeParse(result.value ?? null);
    const next = parsed.success ? parsed.data : null;
    if (JSON.stringify(next) !== JSON.stringify(select)) {
      select = next;
      broadcast({ type: "select", select });
    }
  }

  async function readSelection(viewer: Viewer, shown: string | null, answerStarted: () => void): Promise<void> {
    let selection: Extract<LiveMessage, { type: "selection" }> | null = null;
    let errorMessage: string | null = null;
    let changedControl: LiveControl | null = null;
    let timeout: ReturnType<typeof setTimeout> | undefined;
    try {
      if (!sessionId) throw new Error("no active page");
      const sid = sessionId;
      const read = readPageSelection(cdp, sid);
      const result = await Promise.race([
        read,
        new Promise<never>((_, reject) => {
          timeout = setTimeout(() => reject(new Error("selection read timed out")), 2000);
        }),
      ]);
      const permission = await mayAct(viewer, { type: "copy" }, shown);
      if (!viewers.has(viewer)) return;
      if (!permission.allowed) {
        selection = { type: "selection", failed: true };
        errorMessage = permission.message ?? "Couldn't read selected text from the page.";
        changedControl = permission.control ?? null;
      } else {
        selection = { type: "selection", text: result.text, truncated: result.truncated };
      }
    } catch {
      if (!viewers.has(viewer)) return;
      selection = { type: "selection", failed: true };
      errorMessage = "Couldn't read selected text from the page.";
    } finally {
      if (timeout) clearTimeout(timeout);
    }
    if (!viewers.has(viewer) || !selection) return;
    answerStarted();
    if (changedControl) tell(viewer, { type: "control", control: changedControl });
    if (errorMessage) tell(viewer, { type: "error", message: errorMessage });
    tell(viewer, selection);
  }

  /** Sends all the keys at once, so no other input gets in between; the browser handles them in order. */
  async function pressKeys(keys: string[]): Promise<void> {
    const sid = sessionId;
    if (!sid) return;
    const events = keys.flatMap((key) =>
      (["down", "up"] as const).map((event) => ({ type: "key", event, key, code: key, modifiers: 0 }) as const),
    );
    await Promise.all(events.map((e) => cdp.send("Input.dispatchKeyEvent", keyParams(e), sid)));
  }

  /**
   * Input, and who takes control, count in the order they came, however long each control check takes: a click's "up"
   * must never overtake its "down". `ready` waits its turn: it checks, prepares, and returns what to do (null =
   * nothing). The browser's answer to that isn't waited for: the click that opens a page dialog is answered once that
   * dialog is closed, and closing it is input too.
   */
  let lastReady: Promise<unknown> = Promise.resolve();
  async function inOrder(ready: () => Promise<(() => Promise<void>) | null>): Promise<void> {
    const started = lastReady.then(async () => ({ finished: (await ready())?.() }));
    lastReady = started.catch(() => {});
    await (await started).finished;
  }

  /**
   * What has to happen before some input can be sent, such as writing the chosen files; later input waits for it.
   * Returns what to do then, or null for input that needs no such step.
   */
  async function prepare(m: ViewerMessage, from: Viewer): Promise<(() => Promise<void>) | null> {
    const sid = sessionId;
    if (sid && m.type === "history" && (m.action === "back" || m.action === "forward")) {
      const history = await inTime(cdp.send("Page.getNavigationHistory", undefined, sid), "the browser didn't answer; try again");
      const entry = history.entries[history.currentIndex + (m.action === "back" ? -1 : 1)];
      return async () => {
        if (!entry) return;
        if (!mayVisit(from.reach, entry.url)) return tell(from, { type: "error", message: "only http and https addresses can be opened" });
        heading(entry.url);
        await cdp.send("Page.navigateToHistoryEntry", { entryId: entry.id }, sid);
      };
    }
    if (sid && m.type === "files" && chooser) {
      const target = chooser;
      chooser = null;
      broadcast({ type: "fileChooser", chooser: null });
      const files = await saveFiles(target.multiple ? m.files : m.files.slice(0, 1));
      return async () => {
        if (files.length) await cdp.send("DOM.setFileInputFiles", { files, backendNodeId: target.backendNodeId }, sid);
      };
    }
    return null;
  }

  /** A step others wait for must end: input behind it, such as closing a page dialog, would never be sent. */
  function inTime<T>(step: Promise<T>, message: string): Promise<T> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const late = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error(message)), stepTimeoutMs);
    });
    return Promise.race([step, late]).finally(() => clearTimeout(timer));
  }

  /** Writes files chosen by a viewer to a folder of their own; returns their paths. */
  async function saveFiles(files: Extract<ViewerMessage, { type: "files" }>["files"]): Promise<string[]> {
    if (files.length === 0) return [];
    const dir = join(uploadDir, randomUUID());
    await mkdir(dir, { recursive: true });
    const paths: string[] = [];
    let total = 0;
    for (const f of files) {
      const data = Buffer.from(f.base64, "base64");
      total += data.length;
      if (total > MAX_UPLOAD_BYTES)
        throw new Error(`files over ${MAX_UPLOAD_BYTES / 1024 / 1024} MB can't be uploaded through the live view`);
      const path = join(dir, basename(f.name));
      await writeFile(path, data);
      paths.push(path);
    }
    return paths;
  }

  async function handle(m: ViewerMessage): Promise<void> {
    const sid = sessionId;
    if (!sid && m.type !== "tab") return;
    switch (m.type) {
      case "copy":
        return;
      case "mouse": {
        buttons = nextButtons(m, buttons);
        await cdp.send("Input.dispatchMouseEvent", mouseParams(m, buttons), sid ?? undefined);
        if (m.event === "up" && m.button === "left") await readSelect();
        return;
      }
      case "wheel":
        await cdp.send("Input.dispatchMouseEvent", wheelParams(m), sid ?? undefined);
        return;
      case "key":
        await cdp.send("Input.dispatchKeyEvent", keyParams(m), sid ?? undefined);
        if (m.event === "up" && (m.key === "Tab" || m.key === "Enter" || m.key === " ")) await readSelect();
        return;
      case "paste":
        await cdp.send("Input.insertText", { text: m.text }, sid ?? undefined);
        return;
      case "navigate": {
        const url = normalizeUrl(m.url);
        heading(url);
        const result = await cdp.send("Page.navigate", { url }, sid ?? undefined);
        if (result.isDownload) heading(undefined);
        if (result.isDownload || result.errorText) setPage(settled(page));
        return;
      }
      case "history":
        // Back and forward: see prepare().
        if (m.action === "reload") await cdp.send("Page.reload", undefined, sid ?? undefined);
        if (m.action === "stop") await cdp.send("Page.stopLoading", undefined, sid ?? undefined);
        return;
      case "tab": {
        if (m.action === "new") {
          const { targetId } = await cdp.send("Target.createTarget", { url: "about:blank" });
          ownTabs.add(targetId);
          tabs.set(targetId, { title: "New tab", url: "about:blank" });
          await attach(targetId);
          return;
        }
        if (!m.id || !tabs.has(m.id)) return;
        if (m.action === "activate") {
          await cdp.send("Target.activateTarget", { targetId: m.id });
          await attach(m.id);
          return;
        }
        // The browser quits when its last tab closes, so the last one stays.
        if (tabs.size <= 1) {
          broadcast({ type: "error", message: "the last tab can't be closed; close the browser instead" });
          return;
        }
        await cdp.send("Target.closeTarget", { targetId: m.id });
        return;
      }
      case "dialog":
        if (!dialog) return;
        await cdp.send(
          "Page.handleJavaScriptDialog",
          { accept: m.accept, ...(m.promptText !== undefined ? { promptText: m.promptText } : {}) },
          sid ?? undefined,
        );
        return;
      case "select": {
        if (!select) return;
        const index = Math.max(0, Math.min(m.index, select.options.length - 1));
        select = null;
        broadcast({ type: "select", select: null });
        // Keyboard keeps it trusted: close the popup, go to the first option, step down to the chosen one.
        await pressKeys(["Escape", "Home", ...Array<string>(index).fill("ArrowDown")]);
        return;
      }
    }
  }

  /**
   * Whether this viewer may send this now; tells them why not. `shown` is the tab they saw when they sent it: what
   * they meant for one tab must not reach another, which may belong to a run.
   */
  async function mayAct(
    v: Viewer,
    m: ViewerMessage,
    shown: string | null,
  ): Promise<{ allowed: true } | { allowed: false; message?: string; control?: LiveControl }> {
    if (v.lost && (await dismissLost(v))) return { allowed: false };
    // Closing names its tab, which needn't be the one shown.
    const target = m.type === "tab" && m.action === "close" && m.id ? m.id : activeTarget;
    const control = await controlFor(v, target).catch((e: unknown) => {
      onError("checking who controls the tab", e);
      throw new Error("couldn't check who controls this tab, so nothing was sent; try again");
    });
    if (!viewers.has(v)) return { allowed: false };
    // The pointer passing over the picture needs no answer.
    const deliberate = m.type !== "wheel" && !("event" in m && m.event !== "down");
    const why = refused(v.reach, situation(v), m);
    if (why !== null) return { allowed: false, ...(deliberate ? { message: why } : {}) };
    if (m.type !== "tab" && sessionId !== shown) {
      return {
        allowed: false,
        ...(deliberate ? { message: "another tab came to the front, so nothing was sent; try again" } : {}),
      };
    }
    if (!control.you) {
      return { allowed: false, message: refusal(control), ...(target === activeTarget ? { control } : {}) };
    }
    if (control.run === null && manual === null) {
      setManual(v); // the first to act on a free tab is in control of the free tabs
      void refreshControl();
    }
    return { allowed: true };
  }

  function reportRefusal(v: Viewer, permission: Exclude<Awaited<ReturnType<typeof mayAct>>, { allowed: true }>): void {
    if (permission.control) tell(v, { type: "control", control: permission.control });
    if (permission.message) tell(v, { type: "error", message: permission.message });
  }

  /** Finds a run's tab among those open, and the tabs opened from it. */
  async function adopt(run: string): Promise<void> {
    const owners = await Promise.all([...tabs.keys()].map(async (id) => [id, (await ownerOf(id).catch(() => null))?.run] as const));
    const members = memory.members(run);
    const others = new Set<string>();
    for (const [id, owner] of owners) {
      if (owner === run) {
        members.add(id);
        memory.runTab.set(run, id);
      } else if (owner !== undefined) {
        others.add(id);
        members.delete(id);
      }
    }
    addOpened(members, tabs, others);
  }

  /** What the browser says of a tab, keeping what only the session knows, and adds it to the runs it belongs with. */
  function noteTab(t: Protocol.Target.TargetInfo): void {
    const tab = {
      title: t.title,
      url: t.url,
      infoUrl: t.url,
      goingUrl: tabs.get(t.targetId)?.goingUrl,
      openers: [t.openerId, t.openerFrameId].filter((o) => o !== undefined),
    };
    tabs.set(t.targetId, tab);
    for (const members of memory.runs()) if (openedBy(tab, members)) members.add(t.targetId);
  }

  async function start(): Promise<void> {
    if (downloadWatch) {
      unsubscribe.push(
        downloadWatch.subscribe((update) => {
          if (update.began && page.loading && update.began.frameId === activeTarget) setPage(settled(page));
          if (update.began?.id) {
            // Whose download it is: that of whoever holds the run whose tab it started in, watching now.
            const { frameId, id } = update.began;
            for (const v of viewers)
              if (v.reach.kind === "run" && mayTouch(v, frameId)) memory.downloads.set(id, { run: v.reach.run, user: v.reach.user });
          }
          broadcast({ type: "downloads", downloads: update.downloads });
        }),
      );
    }
    unsubscribe.push(
      cdp.on("Page.screencastFrame", (f, sid) => {
        if (sid !== sessionId || !sessionId) return;
        const ackSession = sessionId;
        const size = { width: f.metadata.deviceWidth, height: f.metadata.deviceHeight };
        if (!screen || screen.width !== size.width || screen.height !== size.height) {
          screen = size;
          broadcast({ type: "screen", ...size });
        }
        const jpeg = Buffer.from(f.data, "base64");
        // Acknowledge only after every viewer got it: a slow network gets fewer frames, not a growing queue.
        const watching = [...viewers].filter((v) => mayTouch(v, activeTarget));
        void Promise.all(watching.map((v) => v.sendFrame(jpeg).catch(() => {}))).then(() =>
          send(cdp.send("Page.screencastFrameAck", { sessionId: f.sessionId }, ackSession), "acknowledging a frame"),
        );
      }),
      // The main frame has the tab's own id; other frames (ads, embedded pages) don't concern the address bar.
      cdp.on("Page.frameStartedNavigating", (e, sid) => {
        if (sid !== sessionId || e.frameId !== activeTarget) return;
        const next = started(page, e);
        if (next !== page) heading(e.url);
        setPage(next);
      }),
      cdp.on("Page.frameNavigated", ({ frame }, sid) => {
        if (sid !== sessionId || frame.id !== activeTarget) return;
        // The address first: the tab's own news of it comes a moment later, and the bar would show the old one meanwhile.
        const tab = tabs.get(frame.id);
        if (tab) {
          tabs.set(frame.id, { ...tab, url: addressOf(frame), goingUrl: undefined });
          announce();
          if (tab.url !== addressOf(frame)) broadcast({ type: "tabs", tabs: tabList() });
        }
        setPage(arrived(page, frame));
      }),
      cdp.on("Page.frameStoppedLoading", ({ frameId }, sid) => {
        if (sid !== sessionId || frameId !== activeTarget) return;
        heading(undefined);
        setPage(settled(page));
      }),
      cdp.on("Page.javascriptDialogOpening", (d, sid) => {
        if (sid !== sessionId) return;
        dialog = { kind: d.type, message: d.message, defaultPrompt: d.defaultPrompt ?? "" };
        broadcast({ type: "dialog", dialog });
      }),
      cdp.on("Page.javascriptDialogClosed", (_d, sid) => {
        if (sid !== sessionId) return;
        dialog = null;
        broadcast({ type: "dialog", dialog: null });
      }),
      cdp.on("Page.fileChooserOpened", (fc, sid) => {
        if (sid !== sessionId || fc.backendNodeId === undefined) return;
        chooser = { backendNodeId: fc.backendNodeId, multiple: fc.mode === "selectMultiple" };
        broadcast({ type: "fileChooser", chooser: { multiple: chooser.multiple } });
      }),
      cdp.on("Target.targetCreated", ({ targetInfo: t }) => {
        if (t.type !== "page") return;
        noteTab(t);
        broadcast({ type: "tabs", tabs: tabList() });
        // A tab opened by the page (a link to a new tab, a pop-up) or by a script comes to the front, as it would in
        // a real window. Links with target=_blank have no opener nowadays, so every tab baton didn't open counts.
        if (!ownTabs.has(t.targetId)) void send(attach(t.targetId), "following a new tab");
      }),
      cdp.on("Target.targetInfoChanged", ({ targetInfo: t }) => {
        if (!tabs.has(t.targetId)) return;
        noteTab(t);
        announce();
        broadcast({ type: "tabs", tabs: tabList() });
      }),
      cdp.on("Target.targetDestroyed", ({ targetId }) => {
        memory.forgetTab(targetId);
        if (!tabs.delete(targetId)) return;
        broadcast({ type: "tabs", tabs: tabList() });
        if (targetId === activeTarget) {
          sessionId = null;
          const next = tabs.keys().next().value;
          if (next) void send(attach(next), "switching to the next tab");
        }
      }),
    );
    cdp.onClose(() => end("the browser closed"));

    await cdp.send("Target.setDiscoverTargets", { discover: true });
    const { targetInfos } = await cdp.send("Target.getTargets", undefined);
    for (const t of targetInfos) if (t.type === "page") noteTab(t);
    // A run waiting for someone comes first: that's the tab whoever opens the live view is there for.
    const pages = targetInfos.filter((t) => t.type === "page");
    let first = pages.find((t) => t.attached) ?? pages[0];
    for (const t of pages) {
      const owner = await ownerOf(t.targetId).catch(() => null);
      if (owner?.status === "needs_takeover") {
        first = t;
        break;
      }
    }
    if (!first) throw new Error("the browser has no page to show");
    await attach(first.targetId);
  }

  function removeViewer(v: Viewer): void {
    if (!viewers.delete(v)) return;
    lastControl.delete(v);
    inFront.delete(v);
    if (manual === v) {
      setManual(null);
      void refreshControl();
    }
    if (viewers.size > 0) broadcast({ type: "viewers", count: viewers.size });
    else endIfUnwatched();
  }

  /** Nobody is watching: stop the screencast and give the page its own file picker back. */
  function endIfUnwatched(): void {
    if (ended || joining > 0 || viewers.size > 0) return;
    const sid = sessionId;
    if (sid) {
      void cdp.send("Page.stopScreencast", undefined, sid).catch(() => {});
      void cdp.send("Page.setInterceptFileChooserDialog", { enabled: false }, sid).catch(() => {});
    }
    ended = true;
    clearInterval(controlTimer);
    for (const u of unsubscribe) u();
    cdp.close();
    onEnd();
  }

  /**
   * What has to be known before a viewer is let in. False when they aren't: their claim went while they were joining,
   * and `closed` is all they're sent.
   */
  async function admit(v: Viewer): Promise<boolean> {
    joining++;
    let reason: string | null;
    try {
      if (v.reach.kind === "run") await adopt(v.reach.run);
      reason = await whyLost(v);
      // The browser may have closed meanwhile.
      if (ended) reason ??= "the browser closed";
    } catch (e) {
      joining--;
      endIfUnwatched();
      throw e;
    }
    joining--;
    if (reason === null) return true;
    v.send({ type: "closed", reason });
    v.close(reason);
    endIfUnwatched();
    return false;
  }

  return {
    start,
    /** False when they weren't let in (see `admit`). */
    async addViewer(v: Viewer): Promise<boolean> {
      // Nothing is awaited for those who need no claim, so they're in at once.
      if ((v.reach.kind !== "all" || v.lost) && !(await admit(v))) return false;
      viewers.add(v);
      const front = mayTouch(v, activeTarget);
      inFront.set(v, front);
      if (front) sendState(v);
      else sendElsewhere(v);
      tell(v, { type: "downloads", downloads: downloadWatch?.snapshot() ?? [] });
      broadcast({ type: "viewers", count: viewers.size });
      await refreshControl().catch(() => {});
      await snapshotFor(v).catch((e: unknown) => onError("sending the first picture", e));
      return true;
    },
    removeViewer,
    async handle(m: ViewerMessage, from: Viewer): Promise<void> {
      const shown = sessionId;
      let copyAnswerStarted = false;
      try {
        await inOrder(async () => {
          // Whoever left meanwhile neither acts nor takes control any more.
          if (!viewers.has(from)) return null;
          if (m.type === "claims") {
            from.claims = new Set(m.claims);
            return () => refreshControl();
          }
          if (m.type === "takeControl") {
            const why = refused(from.reach, situation(from), m);
            if (why !== null) {
              tell(from, { type: "error", message: why });
              return null;
            }
            setManual(from);
            return () => refreshControl();
          }
          if (m.type === "copy") {
            const permission = await mayAct(from, m, shown);
            if (!permission.allowed) {
              if (!viewers.has(from)) return null;
              copyAnswerStarted = true;
              reportRefusal(from, permission);
              return async () => {
                if (viewers.has(from)) tell(from, { type: "selection", failed: true });
              };
            }
            return () => readSelection(from, shown, () => (copyAnswerStarted = true));
          }
          // Choosing which tab to watch is free; everything else is input, for whoever controls the tab.
          if (m.type === "tab" && m.action === "activate") {
            if (from.lost && (await dismissLost(from))) return null;
            const why = refused(from.reach, situation(from), m);
            if (why === null) return () => handle(m);
            tell(from, { type: "error", message: why });
            return null;
          }
          const permission = await mayAct(from, m, shown);
          if (!permission.allowed) {
            reportRefusal(from, permission);
            return null;
          }
          const prepared = await prepare(m, from);
          if (!prepared) return () => handle(m);
          // Preparing took a while: they may have left, or lost control, or another tab may be shown.
          const preparedPermission = await mayAct(from, m, shown);
          if (!preparedPermission.allowed) {
            reportRefusal(from, preparedPermission);
            return null;
          }
          return prepared;
        });
      } catch (e) {
        if (m.type === "copy") {
          if (copyAnswerStarted || !viewers.has(from)) return;
          copyAnswerStarted = true;
          tell(from, { type: "error", message: "Couldn't read selected text from the page." });
          tell(from, { type: "selection", failed: true });
        } else {
          tell(from, { type: "error", message: failure(from.reach, e as Error) });
        }
      }
    },
    end,
    download(id: string) {
      return downloadWatch?.lookup(id) ?? null;
    },
  };
}
export type LiveSession = ReturnType<typeof liveSession>;
