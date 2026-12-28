import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { LiveDownload, LiveMessage, ViewerMessage } from "@baton/shared";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { DownloadUpdate } from "../browser/downloads.ts";
import type { CdpConnection, CdpEvent, CdpMethod } from "./cdp.ts";
import { liveHub } from "./hub.ts";
import { keyCode, keyParams, mouseParams, nextButtons, normalizeUrl } from "./input.ts";
import { runMemory } from "./reach.ts";
import { readSelection } from "./selection.ts";
import { liveSession, type Viewer } from "./session.ts";

describe("input", () => {
  it("maps mouse events with the buttons held", () => {
    const down = { type: "mouse", event: "down", x: 10, y: 20, button: "left", clicks: 1, modifiers: 0 } as const;
    const held = nextButtons(down, 0);
    expect(held).toBe(1);
    expect(mouseParams(down, held)).toEqual({
      type: "mousePressed",
      x: 10,
      y: 20,
      button: "left",
      buttons: 1,
      clickCount: 1,
      modifiers: 0,
    });
    expect(nextButtons({ ...down, event: "up" }, held)).toBe(0);
  });
  it("types printable keys and sends Enter with its key code", () => {
    expect(keyParams({ type: "key", event: "down", key: "a", code: "KeyA", modifiers: 0 })).toMatchObject({
      type: "keyDown",
      text: "a",
      windowsVirtualKeyCode: 65,
    });
    expect(keyParams({ type: "key", event: "down", key: "Enter", code: "Enter", modifiers: 0 })).toMatchObject({
      type: "keyDown",
      text: "\r",
      windowsVirtualKeyCode: 13,
    });
    expect(keyParams({ type: "key", event: "down", key: "Backspace", code: "Backspace", modifiers: 0 })).toMatchObject({
      type: "rawKeyDown",
      windowsVirtualKeyCode: 8,
    });
    expect(keyParams({ type: "key", event: "up", key: "a", code: "KeyA", modifiers: 0 })).not.toHaveProperty("text");
  });
  it("doesn't type text for shortcuts like Ctrl+A", () => {
    expect(keyParams({ type: "key", event: "down", key: "a", code: "KeyA", modifiers: 2 })).toMatchObject({ type: "rawKeyDown" });
    expect(keyParams({ type: "key", event: "down", key: "a", code: "KeyA", modifiers: 2 })).not.toHaveProperty("text");
  });
  it("finds key codes for digits, punctuation and arrows", () => {
    expect(keyCode("7", "Digit7")).toBe(55);
    expect(keyCode("&", "Digit7")).toBe(55);
    expect(keyCode("ArrowDown", "ArrowDown")).toBe(40);
    expect(keyCode(",", "Comma")).toBe(188);
  });
  it("normalizes what's typed in the address bar", () => {
    expect(normalizeUrl("example.com/x")).toBe("https://example.com/x");
    expect(normalizeUrl("localhost:4600/login")).toBe("http://localhost:4600/login");
    expect(normalizeUrl("192.168.0.20:4700")).toBe("http://192.168.0.20:4700");
    expect(normalizeUrl("http://a.b")).toBe("http://a.b");
    expect(normalizeUrl("about:blank")).toBe("about:blank");
  });
});

/** A pretend browser at the other end of CDP: records commands, answers them, and emits events on request. */
function fakeCdp(own: Record<string, (p: unknown) => unknown> = {}) {
  const sent: { method: string; params: unknown; sessionId: string | undefined }[] = [];
  const listeners = new Map<string, Set<(p: unknown, s: string | undefined) => void>>();
  const closeListeners: (() => void)[] = [];
  let closed = false;
  let nextSession = 1;
  const targets = [
    { targetId: "t1", type: "page", title: "Sign in", url: "http://site/login", attached: true, canAccessOpener: false },
    { targetId: "w1", type: "service_worker", title: "", url: "", attached: false, canAccessOpener: false },
  ];
  let evaluateResult: unknown = null;
  const answers: Record<string, (p: unknown) => unknown> = {
    "Target.getTargets": () => ({ targetInfos: targets }),
    "Target.attachToTarget": () => ({ sessionId: `s${nextSession++}` }),
    "Target.createTarget": () => ({ targetId: "t9" }),
    "Page.getLayoutMetrics": () => ({ cssVisualViewport: { clientWidth: 1280, clientHeight: 720 } }),
    "Page.captureScreenshot": () => ({ data: Buffer.from("still").toString("base64") }),
    "Page.getFrameTree": () => ({ frameTree: { frame: { id: "f1" } } }),
    "Page.createIsolatedWorld": () => ({ executionContextId: 7 }),
    "Runtime.evaluate": () => ({ result: { type: "object", value: evaluateResult } }),
    "Page.getNavigationHistory": () => ({ currentIndex: 1, entries: [{ id: 10 }, { id: 11 }] }),
    ...own,
  };
  const cdp: CdpConnection = {
    async send(method, params, sessionId) {
      sent.push({ method, params, sessionId });
      const answer = answers[method];
      // The fake answers with the shapes the session reads; typed loosely on purpose.
      return (answer ? answer(params) : {}) as never;
    },
    on(event, listener) {
      const set = listeners.get(event) ?? new Set();
      const l = listener as (p: unknown, s: string | undefined) => void;
      set.add(l);
      listeners.set(event, set);
      return () => set.delete(l);
    },
    onClose: (l) => void closeListeners.push(l),
    close: () => {
      closed = true;
    },
  };
  return {
    cdp,
    sent,
    methods: (m: CdpMethod) => sent.filter((s) => s.method === m),
    emit: (event: CdpEvent, params: unknown, sessionId?: string) => {
      for (const l of listeners.get(event) ?? []) l(params, sessionId);
    },
    drop: () => {
      for (const l of closeListeners) l();
    },
    isClosed: () => closed,
    setEvaluate: (v: unknown) => {
      evaluateResult = v;
    },
    setAnswer: (method: string, answer: (p: unknown) => unknown) => {
      answers[method] = answer;
    },
  };
}

let viewerCount = 0;
function fakeViewer() {
  const messages: LiveMessage[] = [];
  const frames: string[] = [];
  let closedWith: string | null = null;
  const viewer: Viewer = {
    id: `v${++viewerCount}`,
    name: "a viewer",
    claims: new Set(),
    reach: { kind: "all" },
    send: (m) => void messages.push(m),
    sendFrame: async (jpeg) => void frames.push(jpeg.toString()),
    close: (reason) => {
      closedWith = reason;
    },
  };
  return {
    viewer,
    messages,
    frames,
    last: <T extends LiveMessage["type"]>(t: T) => messages.filter((m) => m.type === t).at(-1),
    closedWith: () => closedWith,
  };
}

const tick = () => new Promise((r) => setTimeout(r, 0));

describe("readSelection cleanup", () => {
  function cdpWithFocusedObject() {
    const f = fakeCdp();
    let evaluation = 0;
    f.setAnswer("Runtime.evaluate", () => {
      evaluation++;
      return evaluation % 2 === 1
        ? { result: { type: "object", value: { text: "selected text", truncated: false } } }
        : { result: { type: "object", objectId: "focused" } };
    });
    f.setAnswer("DOM.describeNode", () => ({ node: { nodeName: "INPUT", shadowRoots: [] } }));
    f.setAnswer("Runtime.releaseObject", () => {
      throw new Error("release failed");
    });
    return f;
  }

  it("keeps the selection result when releasing the focused object fails", async () => {
    const f = cdpWithFocusedObject();
    await expect(readSelection(f.cdp, "s1")).resolves.toEqual({ text: "selected text", truncated: false });
  });

  it("keeps the original read error when releasing the focused object also fails", async () => {
    const f = cdpWithFocusedObject();
    const readError = new Error("node description failed");
    f.setAnswer("DOM.describeNode", () => {
      throw readError;
    });
    await expect(readSelection(f.cdp, "s1")).rejects.toBe(readError);
  });
});

function deferredSelectionRead(f: ReturnType<typeof fakeCdp>) {
  let resolveSelection: ((value: unknown) => void) | undefined;
  let resolveFocused: ((value: unknown) => void) | undefined;
  let startSelection!: () => void;
  let startFocused!: () => void;
  let evaluations = 0;
  const selectionStarted = new Promise<void>((resolve) => (startSelection = resolve));
  const focusedStarted = new Promise<void>((resolve) => (startFocused = resolve));
  f.setAnswer("Runtime.evaluate", () => {
    evaluations++;
    if (evaluations === 1) {
      startSelection();
      return new Promise((resolve) => (resolveSelection = resolve));
    }
    if (evaluations === 2) {
      startFocused();
      return new Promise((resolve) => (resolveFocused = resolve));
    }
    throw new Error("unexpected evaluator call");
  });
  return {
    selectionStarted,
    focusedStarted,
    answerSelection() {
      if (!resolveSelection) throw new Error("selection evaluation didn't start");
      resolveSelection({ result: { type: "object", value: { text: "private text", truncated: false } } });
    },
    answerFocused() {
      if (!resolveFocused) throw new Error("focused-node evaluation didn't start");
      resolveFocused({ result: { type: "undefined" } });
    },
    evaluations: () => evaluations,
  };
}

describe("liveSession", () => {
  let dir: string;
  let ended: number;
  let f: ReturnType<typeof fakeCdp>;
  let session: ReturnType<typeof liveSession>;
  let errors: unknown[];
  let ownerChecks: number;
  let downloadSnapshot: LiveDownload[];
  let publishDownload: (update: DownloadUpdate) => void;

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "baton-live-"));
    ended = 0;
    errors = [];
    ownerChecks = 0;
    f = fakeCdp();
    downloadSnapshot = [];
    const listeners = new Set<(update: DownloadUpdate) => void>();
    publishDownload = (update) => {
      downloadSnapshot = update.downloads;
      for (const listener of listeners) listener(update);
    };
    session = liveSession({
      cdp: f.cdp,
      uploadDir: dir,
      onEnd: () => ended++,
      onError: (_context, error) => errors.push(error),
      ownerOf: async () => {
        ownerChecks++;
        return null;
      },
      downloadWatch: {
        snapshot: () => downloadSnapshot,
        lookup: () => null,
        subscribe(listener) {
          listeners.add(listener);
          return () => listeners.delete(listener);
        },
      },
    });
    await session.start();
  });
  afterEach(() => rm(dir, { recursive: true, force: true }));

  it("attaches to the open page, intercepts file pickers and starts the screencast", () => {
    expect(f.methods("Target.attachToTarget")[0]?.params).toEqual({ targetId: "t1", flatten: true });
    expect(f.methods("Page.setInterceptFileChooserDialog")[0]).toMatchObject({ params: { enabled: true }, sessionId: "s1" });
    expect(f.methods("Page.startScreencast")[0]).toMatchObject({ params: { format: "jpeg" }, sessionId: "s1" });
  });

  it("gives a new viewer the current state and a still picture", async () => {
    const v = fakeViewer();
    await session.addViewer(v.viewer);
    expect(v.last("screen")).toEqual({ type: "screen", width: 1280, height: 720 });
    expect(v.last("tabs")).toEqual({ type: "tabs", tabs: [{ id: "t1", title: "Sign in", url: "http://site/login", active: true }] });
    expect(v.last("viewers")).toEqual({ type: "viewers", count: 1 });
    expect(v.frames).toEqual(["still"]);
  });

  it("forwards frames and acknowledges each only after the viewers got it", async () => {
    const v = fakeViewer();
    await session.addViewer(v.viewer);
    f.emit(
      "Page.screencastFrame",
      { data: Buffer.from("frame1").toString("base64"), sessionId: 42, metadata: { deviceWidth: 1280, deviceHeight: 720 } },
      "s1",
    );
    await tick();
    expect(v.frames).toContain("frame1");
    expect(f.methods("Page.screencastFrameAck")[0]).toMatchObject({ params: { sessionId: 42 }, sessionId: "s1" });
  });

  it("ignores frames from a tab it no longer shows", async () => {
    const v = fakeViewer();
    await session.addViewer(v.viewer);
    f.emit("Page.screencastFrame", { data: "eA==", sessionId: 1, metadata: { deviceWidth: 1, deviceHeight: 1 } }, "other");
    await tick();
    expect(v.frames).toEqual(["still"]);
  });

  it("returns selected text only to the viewer in control", async () => {
    f.setEvaluate({ text: "selected text", truncated: false });
    const inControl = fakeViewer();
    await session.addViewer(inControl.viewer);
    await session.handle({ type: "copy" }, inControl.viewer);
    expect(inControl.last("selection")).toEqual({ type: "selection", text: "selected text", truncated: false });
    expect(f.methods("Page.createIsolatedWorld")[0]?.params).toEqual({ frameId: "f1", worldName: "baton-live-selection" });
    expect(f.methods("Runtime.evaluate")).toHaveLength(2);
    expect(f.methods("Runtime.evaluate").every(({ params }) => (params as { timeout?: number }).timeout === 1000)).toBe(true);
    expect(f.methods("Runtime.evaluate")[0]?.params).toMatchObject({ contextId: 7, returnByValue: true, timeout: 1000 });
    expect(f.methods("Runtime.enable")).toHaveLength(0);
  });

  it("does not return selection text to a watching viewer", async () => {
    f.setEvaluate({ text: "private text", truncated: false });
    const inControl = fakeViewer();
    const watching = fakeViewer();
    await session.addViewer(inControl.viewer);
    await session.addViewer(watching.viewer);
    await session.handle({ type: "copy" }, inControl.viewer);
    await session.handle({ type: "copy" }, watching.viewer);
    expect(watching.last("selection")).toEqual({ type: "selection", failed: true });
    expect(watching.last("error")).toEqual({
      type: "error",
      message: "a viewer is in control of this tab; you're watching",
    });
  });

  it("reports a truncated selection", async () => {
    f.setEvaluate({ text: "a".repeat(100), truncated: true });
    const v = fakeViewer();
    await session.addViewer(v.viewer);
    await session.handle({ type: "copy" }, v.viewer);
    expect(v.last("selection")).toEqual({ type: "selection", text: "a".repeat(100), truncated: true });
  });

  it("sends a copy answer only once when sending it throws", async () => {
    f.setEvaluate({ text: "selected text", truncated: false });
    const viewer = fakeViewer();
    const send = viewer.viewer.send;
    viewer.viewer.send = (message) => {
      send(message);
      if (message.type === "selection") throw new Error("the socket closed after sending");
    };
    await session.addViewer(viewer.viewer);
    await session.handle({ type: "copy" }, viewer.viewer);
    expect(viewer.messages.filter((m) => m.type === "selection")).toEqual([{ type: "selection", text: "selected text", truncated: false }]);
    expect(viewer.messages.filter((m) => m.type === "error")).toEqual([]);
  });

  it("does not return a selection after control changes during the read", async () => {
    const read = deferredSelectionRead(f);
    const former = fakeViewer();
    const next = fakeViewer();
    await session.addViewer(former.viewer);
    await session.addViewer(next.viewer);
    const copy = session.handle({ type: "copy" }, former.viewer);
    await read.selectionStarted;
    read.answerSelection();
    await read.focusedStarted;
    await session.handle({ type: "takeControl" }, next.viewer);
    read.answerFocused();
    await copy;
    expect(read.evaluations()).toBe(2);
    expect(former.messages.filter((m) => m.type === "selection")).toEqual([{ type: "selection", failed: true }]);
    expect(former.messages.filter((m) => m.type === "error")).toEqual([
      { type: "error", message: "a viewer is in control of this tab; you're watching" },
    ]);
  });

  it("does not return a selection after the requesting viewer leaves", async () => {
    const read = deferredSelectionRead(f);
    const leaving = fakeViewer();
    await session.addViewer(leaving.viewer);
    const other = fakeViewer();
    await session.addViewer(other.viewer);
    const copy = session.handle({ type: "copy" }, leaving.viewer);
    await read.selectionStarted;
    read.answerSelection();
    await read.focusedStarted;
    session.removeViewer(leaving.viewer);
    await tick();
    const checksBeforeRevalidation = ownerChecks;
    read.answerFocused();
    await copy;
    expect(read.evaluations()).toBe(2);
    expect(ownerChecks).toBe(checksBeforeRevalidation + 1);
    expect(leaving.messages.filter((m) => m.type === "selection" || m.type === "error")).toEqual([]);
  });

  it("does not return a selection after the active tab changes", async () => {
    const read = deferredSelectionRead(f);
    const viewer = fakeViewer();
    await session.addViewer(viewer.viewer);
    const copy = session.handle({ type: "copy" }, viewer.viewer);
    await read.selectionStarted;
    read.answerSelection();
    await read.focusedStarted;
    f.emit("Target.targetCreated", {
      targetInfo: { targetId: "t2", type: "page", title: "Other", url: "http://site/other", attached: false },
    });
    await session.handle({ type: "tab", action: "activate", id: "t2" }, viewer.viewer);
    read.answerFocused();
    await copy;
    expect(read.evaluations()).toBe(2);
    expect(viewer.messages.filter((m) => m.type === "selection")).toEqual([{ type: "selection", failed: true }]);
    expect(viewer.messages.filter((m) => m.type === "error")).toEqual([
      { type: "error", message: "another tab came to the front, so nothing was sent; try again" },
    ]);
  });

  it("reports evaluator exceptions without leaking them to viewers or onError", async () => {
    f.setAnswer("Runtime.evaluate", () => ({ exceptionDetails: { text: "private page text" } }));
    const viewer = fakeViewer();
    await session.addViewer(viewer.viewer);
    await session.handle({ type: "copy" }, viewer.viewer);
    expect(viewer.last("selection")).toEqual({ type: "selection", failed: true });
    expect(viewer.last("error")).toEqual({ type: "error", message: "Couldn't read selected text from the page." });
    expect(JSON.stringify(viewer.messages)).not.toContain("private page text");
    expect(errors).toEqual([]);
  });

  it("times out a stuck evaluator and clears the server timer", async () => {
    vi.useFakeTimers();
    try {
      f.setAnswer("Runtime.evaluate", () => new Promise(() => {}));
      const viewer = fakeViewer();
      await session.addViewer(viewer.viewer);
      const copy = session.handle({ type: "copy" }, viewer.viewer);
      await vi.advanceTimersByTimeAsync(2000);
      await copy;
      expect(viewer.last("selection")).toEqual({ type: "selection", failed: true });
      expect(viewer.last("error")).toEqual({ type: "error", message: "Couldn't read selected text from the page." });
      expect(errors).toEqual([]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("turns viewer input into trusted browser input on the shown tab", async () => {
    const v = fakeViewer();
    await session.addViewer(v.viewer);
    await session.handle({ type: "mouse", event: "down", x: 5, y: 6, button: "left", clicks: 1, modifiers: 0 }, v.viewer);
    await session.handle({ type: "paste", text: "hello" }, v.viewer);
    expect(f.methods("Input.dispatchMouseEvent")[0]).toMatchObject({
      params: { type: "mousePressed", x: 5, y: 6, buttons: 1 },
      sessionId: "s1",
    });
    expect(f.methods("Input.insertText")[0]).toMatchObject({ params: { text: "hello" }, sessionId: "s1" });
  });

  // The events are the ones Chrome sends in each case, in their order.
  describe("the address while a page loads", () => {
    const go = (url: string, navigationType = "differentDocument") =>
      f.emit("Page.frameStartedNavigating", { frameId: "t1", url, loaderId: "l", navigationType }, "s1");
    const commit = (frame: { url: string; urlFragment?: string; unreachableUrl?: string }, id = "t1") =>
      f.emit("Page.frameNavigated", { frame: { id, ...frame }, type: "Navigation" }, "s1");
    const stopped = (frameId = "t1") => f.emit("Page.frameStoppedLoading", { frameId }, "s1");
    let v: ReturnType<typeof fakeViewer>;
    const url = () => (v.last("tabs") as Extract<LiveMessage, { type: "tabs" }>).tabs[0]?.url;
    beforeEach(async () => {
      v = fakeViewer();
      await session.addViewer(v.viewer);
    });
    const atRest = { type: "page", loading: false, goingTo: null, failed: false };

    it("says where the page is going, and changes the address only once it's there", () => {
      expect(v.last("page")).toEqual(atRest);
      go("http://site/next");
      expect(v.last("page")).toEqual({ type: "page", loading: true, goingTo: "http://site/next", failed: false });
      expect(url()).toBe("http://site/login");
      const before = v.messages.length;
      commit({ url: "http://site/redirected", urlFragment: "#top" });
      // The new address comes before "arrived", so the old one is never shown as the page's in between.
      expect(v.messages.slice(before).map((m) => m.type)).toEqual(["tabs", "page"]);
      expect(url()).toBe("http://site/redirected#top");
      expect(v.last("page")).toEqual({ type: "page", loading: true, goingTo: null, failed: false });
      stopped();
      expect(v.last("page")).toEqual(atRest);
    });

    it("goes back to the page's address when the load is stopped or was a download", async () => {
      go("http://site/slow");
      await session.handle({ type: "history", action: "stop" }, v.viewer);
      expect(f.methods("Page.stopLoading")).toEqual([{ method: "Page.stopLoading", params: undefined, sessionId: "s1" }]);
      stopped();
      expect(v.last("page")).toEqual(atRest);
      expect(url()).toBe("http://site/login");
    });

    it("restores the shown page when the browser-level tracker reports a download", () => {
      go("http://site/file.txt");
      publishDownload({
        downloads: [
          {
            id: "12345678-1234-4234-8234-123456789abc",
            filename: "file.txt",
            receivedBytes: 0,
            totalBytes: null,
            state: "in_progress",
            startedAt: "2026-12-26T00:00:00.000Z",
          },
        ],
        began: { frameId: "t1" },
      });
      expect(v.last("page")).toEqual(atRest);
      expect(url()).toBe("http://site/login");
    });

    it("clears the address when Page.navigate reports a download", async () => {
      const downloads = fakeCdp({
        "Page.navigate": () => ({ isDownload: true }),
      });
      const downloadSession = liveSession({ cdp: downloads.cdp, uploadDir: dir, onEnd: () => {} });
      await downloadSession.start();
      const downloadViewer = fakeViewer();
      await downloadSession.addViewer(downloadViewer.viewer);
      downloads.emit(
        "Page.frameStartedNavigating",
        { frameId: "t1", url: "http://site/file.txt", loaderId: "l", navigationType: "differentDocument" },
        "s1",
      );
      expect(downloadViewer.last("page")).toMatchObject({ loading: true, goingTo: "http://site/file.txt" });
      await downloadSession.handle({ type: "navigate", url: "http://site/file.txt" }, downloadViewer.viewer);
      expect(downloadViewer.last("page")).toEqual(atRest);
      downloadSession.end("done");
    });

    it("says when the picture is the browser's own error page", () => {
      go("https://down.example.com/");
      commit({ url: "chrome-error://chromewebdata/", unreachableUrl: "https://down.example.com/" });
      stopped();
      expect(v.last("page")).toEqual({ ...atRest, failed: true });
      expect(url()).toBe("https://down.example.com/");
      go("http://site/login");
      commit({ url: "http://site/login" });
      stopped();
      expect(v.last("page")).toEqual(atRest);
    });

    it("says nothing about frames in the page, moves within it, or other tabs", () => {
      const before = v.messages.length;
      f.emit(
        "Page.frameStartedNavigating",
        { frameId: "ad", url: "http://ads/", loaderId: "l", navigationType: "differentDocument" },
        "s1",
      );
      commit({ url: "http://ads/" }, "ad");
      stopped("ad");
      go("http://site/login#x", "historySameDocument");
      go("http://site/login#y", "sameDocument");
      stopped();
      f.emit("Page.frameStartedNavigating", { frameId: "t1", url: "http://x/", loaderId: "l", navigationType: "reload" }, "other");
      expect(v.messages.slice(before)).toEqual([]);
    });

    it("tells someone who joins halfway, and starts afresh on another tab", async () => {
      go("http://site/slow");
      const late = fakeViewer();
      await session.addViewer(late.viewer);
      expect(late.last("page")).toMatchObject({ loading: true, goingTo: "http://site/slow" });
      await session.handle({ type: "tab", action: "new" }, v.viewer);
      expect(v.last("page")).toEqual(atRest);
    });
  });

  it("knows an error page that was there before anyone watched", async () => {
    const own = fakeCdp({
      "Page.getFrameTree": () => ({ frameTree: { frame: { id: "t1", unreachableUrl: "https://down.example.com/" } } }),
    });
    const other = liveSession({ cdp: own.cdp, uploadDir: dir, onEnd: () => {} });
    await other.start();
    const v = fakeViewer();
    await other.addViewer(v.viewer);
    expect(v.last("page")).toEqual({ type: "page", loading: false, goingTo: null, failed: true });
    other.end("done");
  });

  describe("order of input", () => {
    const mouse = (event: "down" | "up") => ({ type: "mouse", event, x: 5, y: 6, button: "left", clicks: 1, modifiers: 0 }) as const;
    const mouseSent = () => f.methods("Input.dispatchMouseEvent").map((s) => (s.params as { type: string }).type);

    it("sends input in the order it came, when a later control check is faster", async () => {
      let delays: number[] = [];
      const slow = liveSession({
        cdp: f.cdp,
        uploadDir: dir,
        onEnd: () => {},
        ownerOf: async () => {
          await new Promise((r) => setTimeout(r, delays.shift() ?? 0));
          return null;
        },
      });
      await slow.start();
      const v = fakeViewer();
      await slow.addViewer(v.viewer);
      delays = [30, 1];
      await Promise.all([slow.handle(mouse("down"), v.viewer), slow.handle(mouse("up"), v.viewer)]);
      expect(mouseSent()).toEqual(["mousePressed", "mouseReleased"]);
    });

    it("lets input that came first through before someone else takes control", async () => {
      let delays: number[] = [];
      const slow = liveSession({
        cdp: f.cdp,
        uploadDir: dir,
        onEnd: () => {},
        ownerOf: async () => {
          await new Promise((r) => setTimeout(r, delays.shift() ?? 0));
          return null;
        },
      });
      await slow.start();
      const [a, b] = [fakeViewer(), fakeViewer()];
      await slow.addViewer(a.viewer);
      await slow.addViewer(b.viewer);
      await slow.handle(mouse("down"), a.viewer);
      delays = [30];
      await Promise.all([slow.handle(mouse("up"), a.viewer), slow.handle({ type: "takeControl" }, b.viewer)]);
      expect(mouseSent()).toEqual(["mousePressed", "mouseReleased"]);
      await slow.handle(mouse("down"), a.viewer);
      expect(mouseSent()).toHaveLength(2); // b has control now
    });

    it("doesn't wait for the browser's answer: a dialog opened by a click can be closed", async () => {
      const v = fakeViewer();
      await session.addViewer(v.viewer);
      const send = f.cdp.send.bind(f.cdp);
      let answerClick = () => {};
      f.cdp.send = (async (method: CdpMethod, params: never, sessionId?: string) => {
        const answer = await send(method, params, sessionId);
        // As Chrome does: the click is answered only once the dialog it opened is closed.
        if (method === "Input.dispatchMouseEvent") await new Promise<void>((resolve) => (answerClick = resolve));
        if (method === "Page.handleJavaScriptDialog") answerClick();
        return answer;
      }) as typeof f.cdp.send;
      const click = session.handle(mouse("up"), v.viewer);
      await tick();
      f.emit("Page.javascriptDialogOpening", { type: "alert", message: "Saved", url: "", hasBrowserHandler: false }, "s1");
      await session.handle({ type: "dialog", accept: true }, v.viewer);
      expect(f.methods("Page.handleJavaScriptDialog")).toHaveLength(1);
      await click;
    });

    it("sends nothing before earlier input that needs a step first: history, chosen files, a choice in a list", async () => {
      const v = fakeViewer();
      await session.addViewer(v.viewer);
      const send = f.cdp.send.bind(f.cdp);
      f.cdp.send = (async (method: CdpMethod, params: never, sessionId?: string) => {
        const answer = await send(method, params, sessionId);
        await tick();
        return answer;
      }) as typeof f.cdp.send;
      const order = async (first: ViewerMessage) => {
        f.sent.length = 0;
        await Promise.all([session.handle(first, v.viewer), session.handle({ type: "paste", text: "x" }, v.viewer)]);
        return f.sent.map((s) => s.method);
      };
      expect(await order({ type: "history", action: "back" })).toEqual([
        "Page.getNavigationHistory",
        "Page.navigateToHistoryEntry",
        "Input.insertText",
      ]);
      f.emit("Page.fileChooserOpened", { frameId: "f1", mode: "selectSingle", backendNodeId: 33 }, "s1");
      expect(await order({ type: "files", files: [{ name: "a.png", base64: "eA==" }] })).toEqual([
        "DOM.setFileInputFiles",
        "Input.insertText",
      ]);
      f.setEvaluate({ options: [{ label: "Red", disabled: false }], selected: 0 });
      await session.handle(mouse("up"), v.viewer);
      expect((await order({ type: "select", index: 1 })).at(-1)).toBe("Input.insertText");
    });

    it("can still close a dialog when the browser never answers an earlier step", async () => {
      const s = liveSession({ cdp: f.cdp, uploadDir: dir, onEnd: () => {}, stepTimeoutMs: 20 });
      await s.start();
      const v = fakeViewer();
      await s.addViewer(v.viewer);
      const send = f.cdp.send.bind(f.cdp);
      f.cdp.send = ((method: CdpMethod, params: never, sessionId?: string) =>
        method === "Page.getNavigationHistory" ? new Promise(() => {}) : send(method, params, sessionId)) as typeof f.cdp.send;
      const back = s.handle({ type: "history", action: "back" }, v.viewer);
      f.emit("Page.javascriptDialogOpening", { type: "alert", message: "Hi", url: "", hasBrowserHandler: false }, "s2");
      await s.handle({ type: "dialog", accept: true }, v.viewer);
      await back;
      expect(f.methods("Page.handleJavaScriptDialog")).toHaveLength(1);
      expect(v.last("error")).toEqual({ type: "error", message: "the browser didn't answer; try again" });
    });

    it("takes a choice in an empty list without failing", async () => {
      const v = fakeViewer();
      await session.addViewer(v.viewer);
      f.setEvaluate({ options: [], selected: -1 });
      await session.handle(mouse("up"), v.viewer);
      await session.handle({ type: "select", index: 0 }, v.viewer);
      expect(v.last("error")).toBeUndefined();
    });

    it("goes on with the next input after one that failed, and tells the viewer", async () => {
      const v = fakeViewer();
      await session.addViewer(v.viewer);
      const send = f.cdp.send.bind(f.cdp);
      f.cdp.send = (async (method: CdpMethod, params: never, sessionId?: string) => {
        if (method === "Input.insertText") throw new Error("no such page");
        return send(method, params, sessionId);
      }) as typeof f.cdp.send;
      await Promise.all([session.handle({ type: "paste", text: "x" }, v.viewer), session.handle(mouse("down"), v.viewer)]);
      expect(v.last("error")).toEqual({ type: "error", message: "no such page" });
      expect(mouseSent()).toEqual(["mousePressed"]);
    });
  });

  describe("who may act", () => {
    const paste = (text: string) => ({ type: "paste", text }) as const;
    const typed = () => f.methods("Input.insertText").map((s) => (s.params as { text: string }).text);

    it("refuses input while it can't find out who owns the tab, and says so", async () => {
      let fails = false;
      const errors: string[] = [];
      const owned = liveSession({
        cdp: f.cdp,
        uploadDir: dir,
        onEnd: () => {},
        onError: (context) => errors.push(context),
        ownerOf: async () => {
          if (fails) throw new Error("database is locked");
          return { run: "r1", status: "running", holder: null };
        },
      });
      await owned.start();
      const v = fakeViewer();
      await owned.addViewer(v.viewer);
      fails = true;
      await owned.handle(paste("x"), v.viewer);
      expect(typed()).toEqual([]);
      expect(v.last("error")).toMatchObject({ message: expect.stringMatching(/couldn't check who controls this tab/) });
      expect(errors).toEqual(["checking who controls the tab"]);
      expect(v.last("control")).toMatchObject({ control: { you: false, run: "r1" } });
    });

    /** Two tabs: t1 is free, t2 belongs to a run's script. The look-up for t1 waits while `slow`. */
    async function withRunTab() {
      const lookUp = { slow: false, answer: () => {} };
      const s = liveSession({
        cdp: f.cdp,
        uploadDir: dir,
        onEnd: () => {},
        ownerOf: async (targetId) => {
          if (targetId === "t2") return { run: "r1", status: "running", holder: null };
          if (lookUp.slow) await new Promise<void>((resolve) => (lookUp.answer = resolve));
          return null;
        },
      });
      await s.start();
      const v = fakeViewer();
      await s.addViewer(v.viewer);
      return { s, v, lookUp };
    }
    const t2 = { targetId: "t2", type: "page", title: "Run", url: "http://site/run", attached: false, canAccessOpener: false };

    it("sends nothing to a run's tab that came to the front during the check", async () => {
      const { s, v, lookUp } = await withRunTab();
      lookUp.slow = true;
      const waiting = [s.handle(paste("x"), v.viewer), s.handle({ type: "wheel", x: 1, y: 1, dx: 0, dy: 9, modifiers: 0 }, v.viewer)];
      await tick();
      f.emit("Target.targetCreated", { targetInfo: t2 });
      await tick();
      lookUp.answer();
      await Promise.all(waiting);
      expect(typed()).toEqual([]);
      expect(f.methods("Input.dispatchMouseEvent")).toEqual([]);
      expect(v.messages.filter((m) => m.type === "error")).toEqual([
        { type: "error", message: "another tab came to the front, so nothing was sent; try again" },
      ]);
    });

    it("doesn't let what was typed right after choosing a run's tab reach it", async () => {
      const { s, v } = await withRunTab();
      f.emit("Target.targetCreated", { targetInfo: t2 });
      await tick();
      await s.handle({ type: "tab", action: "activate", id: "t1" }, v.viewer);
      await Promise.all([s.handle({ type: "tab", action: "activate", id: "t2" }, v.viewer), s.handle(paste("x"), v.viewer)]);
      await s.handle(paste("y"), v.viewer);
      // The fake numbers its sessions in the order tabs were attached.
      const runSessions = f
        .methods("Target.attachToTarget")
        .flatMap((x, i) => ((x.params as { targetId: string }).targetId === "t2" ? [`s${i + 1}`] : []));
      expect(runSessions.length).toBeGreaterThan(0);
      expect(f.methods("Input.insertText").filter((x) => runSessions.includes(x.sessionId ?? ""))).toEqual([]);
    });

    it("doesn't close a run's tab from a free one", async () => {
      const { s, v } = await withRunTab();
      f.emit("Target.targetCreated", { targetInfo: t2 });
      await tick();
      await s.handle({ type: "tab", action: "activate", id: "t1" }, v.viewer);
      await s.handle({ type: "tab", action: "close", id: "t2" }, v.viewer);
      expect(f.methods("Target.closeTarget")).toEqual([]);
      expect(v.last("error")).toMatchObject({ message: expect.stringMatching(/script of run r1 is in control/) });
      expect(v.last("control")).toMatchObject({ control: { you: true, run: null } }); // still about the tab shown
    });

    it("sends nothing for a viewer who left while their input was prepared", async () => {
      const [a, b] = [fakeViewer(), fakeViewer()];
      await session.addViewer(a.viewer);
      await session.addViewer(b.viewer);
      const send = f.cdp.send.bind(f.cdp);
      let answer = () => {};
      f.cdp.send = (async (method: CdpMethod, params: never, sessionId?: string) => {
        if (method === "Page.getNavigationHistory") await new Promise<void>((resolve) => (answer = resolve));
        return send(method, params, sessionId);
      }) as typeof f.cdp.send;
      const back = session.handle({ type: "history", action: "back" }, a.viewer);
      await tick();
      session.removeViewer(a.viewer);
      answer();
      await back;
      expect(f.methods("Page.getNavigationHistory")).toHaveLength(1);
      expect(f.methods("Page.navigateToHistoryEntry")).toEqual([]);
    });

    it("keeps showing the live view when that look-up fails", async () => {
      const failing = liveSession({ cdp: f.cdp, uploadDir: dir, onEnd: () => {}, ownerOf: () => Promise.reject(new Error("locked")) });
      await failing.start();
      const v = fakeViewer();
      await failing.addViewer(v.viewer);
      expect(v.frames).toEqual(["still"]);
    });

    it("drops the input of a viewer who left, and leaves control free for the next one", async () => {
      let answer: (() => void) | null = null;
      let slow = false;
      const s = liveSession({
        cdp: f.cdp,
        uploadDir: dir,
        onEnd: () => {},
        ownerOf: async () => {
          if (slow) await new Promise<void>((resolve) => (answer = resolve));
          return null;
        },
      });
      await s.start();
      const [a, b] = [fakeViewer(), fakeViewer()];
      await s.addViewer(a.viewer);
      await s.addViewer(b.viewer);
      slow = true;
      const waiting = [s.handle(paste("late"), a.viewer), s.handle({ type: "takeControl" }, a.viewer)];
      await tick();
      slow = false;
      s.removeViewer(a.viewer);
      (answer as (() => void) | null)?.();
      await Promise.all(waiting);
      await s.handle(paste("next"), b.viewer);
      expect(typed()).toEqual(["next"]);
    });
  });

  it("shows the page's dialog and passes the answer back", async () => {
    const v = fakeViewer();
    await session.addViewer(v.viewer);
    f.emit("Page.javascriptDialogOpening", { type: "confirm", message: "Delete this draft?", url: "", hasBrowserHandler: false }, "s1");
    expect(v.last("dialog")).toEqual({ type: "dialog", dialog: { kind: "confirm", message: "Delete this draft?", defaultPrompt: "" } });
    await session.handle({ type: "dialog", accept: false }, v.viewer);
    expect(f.methods("Page.handleJavaScriptDialog")[0]?.params).toEqual({ accept: false });
    f.emit("Page.javascriptDialogClosed", { result: false, userInput: "" }, "s1");
    expect(v.last("dialog")).toEqual({ type: "dialog", dialog: null });
  });

  it("hands chosen files to the page's file picker", async () => {
    const v = fakeViewer();
    await session.addViewer(v.viewer);
    f.emit("Page.fileChooserOpened", { frameId: "f1", mode: "selectSingle", backendNodeId: 33 }, "s1");
    expect(v.last("fileChooser")).toEqual({ type: "fileChooser", chooser: { multiple: false } });
    await session.handle({ type: "files", files: [{ name: "../diya.png", base64: Buffer.from("png").toString("base64") }] }, v.viewer);
    const call = f.methods("DOM.setFileInputFiles")[0]?.params as { files: string[]; backendNodeId: number };
    expect(call.backendNodeId).toBe(33);
    expect(call.files[0]).toMatch(/diya\.png$/);
    expect(call.files[0]?.startsWith(dir)).toBe(true); // the name can't climb out of the upload folder
    expect(await readFile(call.files[0] ?? "", "utf8")).toBe("png");
    expect(v.last("fileChooser")).toEqual({ type: "fileChooser", chooser: null });
  });

  it("lists a focused native select's options and picks one with the keyboard", async () => {
    const v = fakeViewer();
    await session.addViewer(v.viewer);
    f.setEvaluate({
      options: [
        { label: "Red", disabled: false },
        { label: "Green", disabled: false },
        { label: "Blue", disabled: false },
      ],
      selected: 0,
    });
    await session.handle({ type: "mouse", event: "up", x: 1, y: 1, button: "left", clicks: 1, modifiers: 0 }, v.viewer);
    expect(v.last("select")).toMatchObject({ select: { selected: 0, options: [{ label: "Red" }, { label: "Green" }, { label: "Blue" }] } });
    expect(f.methods("Runtime.evaluate")[0]?.params).toMatchObject({ contextId: 7 }); // an isolated world, not the page's own
    await session.handle({ type: "select", index: 2 }, v.viewer);
    const keys = f
      .methods("Input.dispatchKeyEvent")
      .map((k) => `${(k.params as { key: string; type: string }).key}:${(k.params as { type: string }).type}`);
    expect(keys).toEqual([
      "Escape:rawKeyDown",
      "Escape:keyUp",
      "Home:rawKeyDown",
      "Home:keyUp",
      "ArrowDown:rawKeyDown",
      "ArrowDown:keyUp",
      "ArrowDown:rawKeyDown",
      "ArrowDown:keyUp",
    ]);
  });

  it("follows a tab the page opens, and keeps the last tab", async () => {
    const v = fakeViewer();
    await session.addViewer(v.viewer);
    f.emit("Target.targetCreated", {
      targetInfo: {
        targetId: "t2",
        type: "page",
        title: "Help",
        url: "http://site/help",
        attached: false,
        openerId: "t1",
        canAccessOpener: true,
      },
    });
    await tick();
    expect(f.methods("Target.attachToTarget").at(-1)?.params).toEqual({ targetId: "t2", flatten: true });
    expect(v.last("tabs")).toMatchObject({
      tabs: [
        { id: "t1", active: false },
        { id: "t2", active: true },
      ],
    });
    f.emit("Target.targetDestroyed", { targetId: "t2" });
    await tick();
    await session.handle({ type: "tab", action: "close", id: "t1" }, v.viewer);
    expect(f.methods("Target.closeTarget")).toHaveLength(0);
    expect(v.last("error")).toMatchObject({ message: expect.stringMatching(/last tab can't be closed/) });
  });

  it("brings the tab it goes on with to the front: Chrome doesn't answer for one in the background", async () => {
    f.emit("Target.targetCreated", { targetInfo: { targetId: "t2", type: "page", title: "Next", url: "http://site/next" } });
    await tick();
    f.emit("Target.targetDestroyed", { targetId: "t2" });
    await tick();
    expect(f.methods("Target.activateTarget").map((s) => s.params)).toContainEqual({ targetId: "t1" });
  });

  it("goes back in history", async () => {
    const v = fakeViewer();
    await session.addViewer(v.viewer);
    await session.handle({ type: "history", action: "back" }, v.viewer);
    expect(f.methods("Page.navigateToHistoryEntry")[0]?.params).toEqual({ entryId: 10 });
  });

  it("stops everything when the last viewer leaves", async () => {
    const a = fakeViewer();
    const b = fakeViewer();
    await session.addViewer(a.viewer);
    await session.addViewer(b.viewer);
    expect(a.last("viewers")).toEqual({ type: "viewers", count: 2 });
    session.removeViewer(a.viewer);
    expect(ended).toBe(0);
    session.removeViewer(b.viewer);
    expect(f.methods("Page.stopScreencast")).toHaveLength(1);
    expect(f.methods("Page.setInterceptFileChooserDialog").at(-1)?.params).toEqual({ enabled: false });
    expect(f.isClosed()).toBe(true);
    expect(ended).toBe(1);
  });

  it("tells viewers when the browser goes away", async () => {
    const v = fakeViewer();
    await session.addViewer(v.viewer);
    f.drop();
    expect(v.last("closed")).toEqual({ type: "closed", reason: "the browser closed" });
    expect(v.closedWith()).toBe("the browser closed");
    expect(ended).toBe(1);
  });
});

describe("a claim lost while joining", () => {
  const RELEASED = "you released the run";
  const holder: Viewer["reach"] = { kind: "run", run: "r1", user: "u1", claim: "cl_1" };

  /** A session on one tab, the run's, whose claim is released while the joining viewer's tabs are looked up. */
  async function releasedDuringJoin() {
    const f = fakeCdp();
    let released = false;
    let joiningNow = false;
    let ended = 0;
    const session = liveSession({
      cdp: f.cdp,
      uploadDir: tmpdir(),
      onEnd: () => ended++,
      ownerOf: async () => {
        if (joiningNow) released = true;
        return { run: "r1", status: "needs_takeover", holder: null };
      },
    });
    await session.start();
    const late = fakeViewer();
    late.viewer.reach = holder;
    late.viewer.lost = async () => (released ? RELEASED : null);
    const join = () => {
      joiningNow = true;
      return session.addViewer(late.viewer);
    };
    return { f, session, late, join, ended: () => ended };
  }

  it("sends the only viewer nothing but the reason, and ends the session", async () => {
    const t = await releasedDuringJoin();
    const stills = t.f.methods("Page.captureScreenshot").length;
    expect(await t.join()).toBe(false);
    expect(t.late.messages).toEqual([{ type: "closed", reason: RELEASED }]);
    expect(t.late.frames).toEqual([]);
    expect(t.late.closedWith()).toBe(RELEASED);
    expect(t.f.methods("Page.captureScreenshot")).toHaveLength(stills);
    expect(t.ended()).toBe(1);
    expect(t.f.isClosed()).toBe(true);
  });

  it("sends nothing but the reason beside another viewer, who goes on watching", async () => {
    const t = await releasedDuringJoin();
    const other = fakeViewer();
    await t.session.addViewer(other.viewer);
    const told = other.messages.length;
    expect(await t.join()).toBe(false);
    expect(t.late.messages).toEqual([{ type: "closed", reason: RELEASED }]);
    expect(t.late.frames).toEqual([]);
    expect(other.messages).toHaveLength(told);
    expect(other.closedWith()).toBeNull();
    expect(t.ended()).toBe(0);
    t.session.removeViewer(other.viewer);
    expect(t.ended()).toBe(1);
  });

  it("isn't ended by the last viewer leaving while someone is still joining", async () => {
    const t = await releasedDuringJoin();
    const other = fakeViewer();
    await t.session.addViewer(other.viewer);
    t.late.viewer.lost = async () => {
      t.session.removeViewer(other.viewer);
      return null;
    };
    expect(await t.join()).toBe(true);
    expect(t.ended()).toBe(0);
    expect(t.late.frames).not.toEqual([]);
  });

  it("leaves no browser connection, session or touch timer behind", async () => {
    vi.useFakeTimers();
    try {
      const f = fakeCdp();
      const touch = vi.fn(async () => {});
      const hub = liveHub({
        browsers: {
          list: async () => [{ profile: "acct-a", state: "open", port: 9222, holders: [] }] as never,
          join: async () => "h1",
          touch: touch as never,
        },
        connect: async () => f.cdp,
        uploadsDir: tmpdir(),
        ownerOf: async () => ({ run: "r1", status: "needs_takeover", holder: null }),
        claims: { find: async () => ({ run: "r1", claimId: "cl_1" }), lost: async () => RELEASED, heldBy: async () => false },
      });
      const late = fakeViewer();
      const { reach: _, ...viewer } = late.viewer;
      const watching = await hub.join("acct-a", { ...viewer, entry: { kind: "run", user: "u1" } });
      await watching.handle({ type: "claims", claims: ["cl_1"] });
      expect(late.messages).toEqual([{ type: "closed", reason: RELEASED }]);
      expect(hub.watched()).toBe(0);
      expect(f.isClosed()).toBe(true);
      await vi.advanceTimersByTimeAsync(10 * 60_000);
      expect(touch).not.toHaveBeenCalled();
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it("takes the viewer out again when holding the browser open fails", async () => {
    const f = fakeCdp();
    const hub = liveHub({
      browsers: {
        list: async () => [{ profile: "acct-a", state: "open", port: 9222, holders: [] }] as never,
        join: async () => "h1",
        touch: (async () => {
          throw new Error("the browser just closed");
        }) as never,
      },
      connect: async () => f.cdp,
      uploadsDir: tmpdir(),
    });
    const { reach: _, ...viewer } = fakeViewer().viewer;
    await expect(hub.join("acct-a", { ...viewer, entry: { kind: "all" } })).rejects.toThrow("the browser just closed");
    expect(hub.watched()).toBe(0);
    expect(f.isClosed()).toBe(true);
  });

  it("reads titles the browser doesn't report a change of, only for the address the list shows", async () => {
    vi.useFakeTimers();
    try {
      const f = fakeCdp();
      const hub = liveHub({
        browsers: {
          list: async () => [{ profile: "acct-a", state: "open", port: 9222, holders: [] }] as never,
          join: async () => "h1",
          touch: (async () => {}) as never,
        },
        connect: async () => f.cdp,
        uploadsDir: tmpdir(),
      });
      const v = fakeViewer();
      const { reach: _, ...viewer } = v.viewer;
      const watching = await hub.join("acct-a", { ...viewer, entry: { kind: "all" } });
      const titles = () => (v.last("tabs") as Extract<LiveMessage, { type: "tabs" }> | undefined)?.tabs.map((t) => t.title);
      const answer = (title: string, url: string) =>
        f.setAnswer("Target.getTargets", () => ({ targetInfos: [{ targetId: "t1", type: "page", title, url, attached: true }] }));

      answer("Set later", "http://site/login");
      await vi.advanceTimersByTimeAsync(2_000);
      expect(titles()).toEqual(["Set later"]);
      answer("Another page", "http://site/elsewhere");
      await vi.advanceTimersByTimeAsync(2_000);
      expect(titles()).toEqual(["Set later"]);
      watching.leave();
    } finally {
      vi.useRealTimers();
    }
  });

  describe("titles asked for on the timer", () => {
    const run = { targetId: "t1", type: "page", title: "Sign in", url: "http://site/login", attached: true };
    async function watched(answer: () => unknown, reach: Viewer["reach"] = { kind: "all" }) {
      const f = fakeCdp({ "Target.getTargets": answer });
      const memory = runMemory();
      memory.members("r1").add("t1");
      memory.runTab.set("r1", "t1");
      const ownerOf = async (id: string) => (id === "t1" ? { run: "r1", status: "needs_takeover" as const, holder: null } : null);
      const session = liveSession({ cdp: f.cdp, uploadDir: tmpdir(), onEnd: () => {}, controlEveryMs: 2_000, memory, ownerOf });
      await session.start();
      const v = fakeViewer();
      v.viewer.reach = reach;
      await session.addViewer(v.viewer);
      const titles = () => (v.last("tabs") as Extract<LiveMessage, { type: "tabs" }> | undefined)?.tabs.map((t) => t.title);
      return { f, v, titles, sent: () => v.messages.filter((m) => m.type === "tabs").length };
    }
    beforeEach(() => void vi.useFakeTimers());
    afterEach(() => void vi.useRealTimers());

    it("aren't asked for again while the browser hasn't answered", async () => {
      let answer: (v: unknown) => void = () => {};
      let slow = false;
      const { f, titles } = await watched(() => (slow ? new Promise((r) => (answer = r)) : { targetInfos: [run] }));
      const before = f.methods("Target.getTargets").length;
      slow = true;
      await vi.advanceTimersByTimeAsync(10_000);
      expect(f.methods("Target.getTargets")).toHaveLength(before + 1);
      answer({ targetInfos: [{ ...run, title: "Late" }] });
      await vi.advanceTimersByTimeAsync(2_000);
      expect(f.methods("Target.getTargets")).toHaveLength(before + 2);
      expect(titles()).toEqual(["Late"]);
    });

    it("don't replace a newer one with an answer that was on its way", async () => {
      let answer: (v: unknown) => void = () => {};
      let slow = false;
      const { f, titles } = await watched(() => (slow ? new Promise((r) => (answer = r)) : { targetInfos: [run] }));
      slow = true;
      await vi.advanceTimersByTimeAsync(2_000);
      f.emit("Target.targetInfoChanged", { targetInfo: { ...run, title: "Newer" } });
      answer({ targetInfos: [{ ...run, title: "Older" }] });
      await vi.advanceTimersByTimeAsync(0);
      expect(titles()).toEqual(["Newer"]);
    });

    it("tell a run's holder nothing about a tab that isn't the run's, not even that it changed", async () => {
      let other = { targetId: "t2", type: "page", title: "Private", url: "http://site/other", attached: false };
      const holder: Viewer["reach"] = { kind: "run", run: "r1", user: "u1", claim: "cl_1" };
      const { f, v, titles, sent } = await watched(() => ({ targetInfos: [run, other] }), holder);
      f.emit("Target.targetCreated", { targetInfo: other });
      await vi.advanceTimersByTimeAsync(2_000);
      const before = sent();
      other = { ...other, title: "Private (1)" };
      await vi.advanceTimersByTimeAsync(2_000);
      f.emit("Target.targetInfoChanged", { targetInfo: { ...other, title: "Private (2)" } });
      expect(sent()).toBe(before);
      expect(titles()).toEqual(["Sign in"]);
      expect(JSON.stringify(v.messages)).not.toContain("Private");
    });
  });
});

describe("a viewer limited to one run, whose user holds two of the profile", () => {
  /** What run \"r2\" and run \"r1\" are to the hub; the same user holds both. */
  const claims = {
    find: async (_profile: string, named: ReadonlySet<string>, _user: string, only?: string) => {
      const found = [...named].map((claimId) => ({ claimId, run: claimId === "cl_1" ? "r1" : "r2" }));
      return found.find((f) => only === undefined || f.run === only) ?? null;
    },
    lost: async () => null,
    heldBy: async () => true,
  };

  function watched() {
    const f = fakeCdp();
    let began: (u: DownloadUpdate) => void = () => {};
    const entry = { id: "d1", filename: "a.txt", state: "completed" as const, path: "/nowhere" };
    const join = vi.fn(async () => "h1");
    const hub = liveHub({
      browsers: {
        list: async () => [{ profile: "acct-a", state: "open", port: 9222, holders: [] }] as never,
        join,
        touch: (async () => {}) as never,
      },
      connect: async () => f.cdp,
      uploadsDir: tmpdir(),
      ownerOf: async () => ({ run: "r1", status: "needs_takeover", holder: null }),
      claims,
      claimWithinMs: 30,
      downloadFolders: {
        watch: async () =>
          ({
            snapshot: () => [],
            lookup: () => entry,
            subscribe: (listener: (u: DownloadUpdate) => void) => {
              began = listener;
              return () => {};
            },
          }) as never,
        lookup: () => entry as never,
      },
    });
    const v = fakeViewer();
    const { reach: _, ...viewer } = v.viewer;
    return { hub, v, viewer, join, begin: () => began({ downloads: [], began: { frameId: "t1", id: "d1" } }) };
  }

  it("gets no view by the other run's claim", async () => {
    const t = watched();
    const watching = await t.hub.join("acct-a", { ...t.viewer, entry: { kind: "run", user: "u1", run: "r2" } });
    const other = watched();
    const limited = await other.hub.join("acct-a", { ...other.viewer, entry: { kind: "run", user: "u1", run: "r1" } });
    await watching.handle({ type: "claims", claims: ["cl_1"] });
    await limited.handle({ type: "claims", claims: ["cl_1"] });
    expect(t.join).not.toHaveBeenCalled();
    expect(t.v.frames).toEqual([]);
    expect(other.join).toHaveBeenCalled();
    watching.leave();
    limited.leave();
  });

  it("downloads nothing of the other run", async () => {
    const t = watched();
    const watching = await t.hub.join("acct-a", { ...t.viewer, entry: { kind: "run", user: "u1" } });
    await watching.handle({ type: "claims", claims: ["cl_1"] });
    t.begin();
    expect(await t.hub.download("acct-a", "d1", { kind: "run", user: "u1", run: "r1" })).not.toBeNull();
    expect(await t.hub.download("acct-a", "d1", { kind: "run", user: "u1", run: "r2" })).toBeNull();
    watching.leave();
  });
});
