import type { LiveMessage, ViewerMessage } from "@baton/shared";
import { describe, expect, it } from "vitest";
import {
  addOpened,
  inReach,
  onWeb,
  openedBy,
  opensBrowserUi,
  outgoing,
  pastes,
  type Reach,
  type ReachTab,
  refused,
  type Situation,
  type View,
} from "./reach.ts";

const ALL: Reach = { kind: "all" };
const RUN: Reach = { kind: "run", run: "r1", user: "u1", claim: "cl_1" };
const SITE = "https://app.example.com/";

/** The kinds of tab there are, from the point of view of run r1. */
const TABS: Record<string, ReachTab> = {
  own: { url: SITE },
  popup: { url: `${SITE}help`, openers: ["own"] },
  popupOfPopup: { url: `${SITE}help/more`, openers: ["popup"] },
  blank: { url: "about:blank", openers: ["own"] },
  file: { url: "file:///etc/hostname", openers: ["own"] },
  chrome: { url: "chrome://settings/", openers: ["own"] },
  devtools: { url: "devtools://devtools/bundled/inspector.html", openers: ["own"] },
  source: { url: SITE, infoUrl: `view-source:${SITE}`, openers: ["own"] },
  leaving: { url: SITE, goingUrl: "file:///etc/hostname", openers: ["own"] },
  other: { url: "https://mail.example.com/" },
  popupOfOther: { url: SITE, openers: ["other"] },
  otherRun: { url: SITE, openers: ["own"] },
};
const members = new Set(["own"]);
addOpened(members, new Map(Object.entries(TABS)), new Set(["otherRun"]));

describe("which tabs are in reach", () => {
  //            tab            | member | seen by run | seen by all
  it.each([
    ["own", true, true],
    ["popup", true, true],
    ["popupOfPopup", true, true],
    ["blank", true, true],
    ["file", true, false],
    ["chrome", true, false],
    ["devtools", true, false],
    ["source", true, false],
    ["leaving", true, false],
    ["other", false, false],
    ["popupOfOther", false, false],
    ["otherRun", false, false],
  ])("%s: the run's %s, shown to its holder %s", (id, member, seen) => {
    expect(members.has(id)).toBe(member);
    expect(inReach(RUN, id, TABS[id], members)).toBe(seen);
    expect(inReach(ALL, id, TABS[id], members)).toBe(true);
  });

  it("shows nothing that isn't there, or before the run's tab is known", () => {
    expect(inReach(RUN, null, undefined, members)).toBe(false);
    expect(inReach(RUN, "gone", undefined, members)).toBe(false);
    expect(inReach(RUN, "own", TABS.own, new Set())).toBe(false);
  });

  it("takes a new tab only when one of the run's opened it", () => {
    expect(openedBy({ url: "", openers: ["own"] }, members)).toBe(true);
    expect(openedBy({ url: "", openers: ["other"] }, members)).toBe(false);
    // A script's or a viewer's new tab names no opener.
    expect(openedBy({ url: "" }, members)).toBe(false);
  });

  it.each([
    ["", true],
    ["about:blank", true],
    ["about:blank#blocked", true],
    ["http://app.example.com", true],
    [SITE, true],
    [`blob:${SITE}1234`, true],
    ["about:version", false],
    ["about:srcdoc", false],
    ["file:///etc/hostname", false],
    ["blob:file:///1234", false],
    ["blob:null/1234", false],
    ["chrome://settings", false],
    ["chrome-error://chromewebdata/", false],
    ["devtools://devtools/x", false],
    [`view-source:${SITE}`, false],
    ["data:text/html,x", false],
    ["javascript:alert(1)", false],
  ])("%j is on the web: %s", (url, expected) => {
    expect(onWeb(url)).toBe(expected);
  });
});

const tab = (id: string) => ({ id, title: id, url: SITE, active: false });
const download = (id: string) => ({
  id,
  filename: `${id}.txt`,
  receivedBytes: 1,
  totalBytes: 1,
  state: "completed" as const,
  startedAt: "2026-12-27T00:00:00.000Z",
});
const view = (front: boolean): View => ({ front, tab: (id) => id === "own", download: (id) => id === "mine", runTab: "own" });

describe("what is sent", () => {
  const onlyInFront: LiveMessage[] = [
    { type: "screen", width: 800, height: 600 },
    { type: "page", loading: true, goingTo: SITE, failed: false },
    { type: "dialog", dialog: { kind: "alert", message: "hello", defaultPrompt: "" } },
    { type: "fileChooser", chooser: { multiple: false } },
    { type: "select", select: { options: [{ label: "a", disabled: false }], selected: 0 } },
    { type: "selection", text: "words", truncated: false },
    { type: "control", control: { you: true, by: { kind: "person", name: "Olive" }, run: "r1" } },
  ];
  it.each(onlyInFront.map((m) => [m.type, m] as const))("%s: to a run's holder only while their tab is in front", (_type, m) => {
    expect(outgoing(RUN, view(true), m)).toBe(m);
    expect(outgoing(RUN, view(false), m)).toBeNull();
    expect(outgoing(ALL, view(false), m)).toBe(m);
  });

  const always: LiveMessage[] = [
    { type: "page", loading: false, goingTo: null, failed: false },
    { type: "dialog", dialog: null },
    { type: "fileChooser", chooser: null },
    { type: "select", select: null },
    { type: "selection", failed: true },
    { type: "viewers", count: 2 },
    { type: "error", message: "no" },
    { type: "closed", reason: "bye" },
    { type: "elsewhere", message: "another tab is in front" },
  ];
  it.each(always.map((m) => [m.type, m] as const))("%s (empty or about nobody): also with another tab in front", (_type, m) => {
    expect(outgoing(RUN, view(false), m)).toBe(m);
  });

  it("lists only their tabs and their downloads", () => {
    expect(outgoing(RUN, view(false), { type: "tabs", tabs: [tab("own"), tab("other")] })).toEqual({
      type: "tabs",
      tabs: [{ ...tab("own"), own: true }],
    });
    expect(outgoing(RUN, view(false), { type: "downloads", downloads: [download("mine"), download("theirs")] })).toEqual({
      type: "downloads",
      downloads: [download("mine")],
    });
  });

  it("sends nothing it doesn't know", () => {
    expect(outgoing(RUN, view(true), { type: "something-new" } as unknown as LiveMessage)).toBeNull();
  });
});

const mouse: ViewerMessage = { type: "mouse", event: "down", x: 1, y: 1, button: "left", clicks: 1, modifiers: 0 };
const key = (k: string, code: string, modifiers = 0): Extract<ViewerMessage, { type: "key" }> => ({
  type: "key",
  event: "down",
  key: k,
  code,
  modifiers,
});

describe("what is accepted", () => {
  const at = (front: boolean): Situation => ({ front, tab: (id) => id === "own" || id === "popup", runTab: "own" });
  /** message | accepted with their tab in front | with another tab in front */
  const TABLE: [string, ViewerMessage, boolean, boolean][] = [
    ["mouse", mouse, true, false],
    ["wheel", { type: "wheel", x: 1, y: 1, dx: 0, dy: 1, modifiers: 0 }, true, false],
    ["key", key("a", "KeyA"), true, false],
    ["paste", { type: "paste", text: "x" }, true, false],
    ["dialog", { type: "dialog", accept: true }, true, false],
    ["files", { type: "files", files: [] }, true, false],
    ["select", { type: "select", index: 0 }, true, false],
    ["copy", { type: "copy" }, true, false],
    ["back", { type: "history", action: "back" }, true, false],
    ["claims", { type: "claims", claims: [] }, true, true],
    ["go to a site", { type: "navigate", url: "app.example.com" }, true, false],
    ["go to a file", { type: "navigate", url: "file:///etc/hostname" }, false, false],
    ["go to settings", { type: "navigate", url: "chrome://settings" }, false, false],
    ["go to a source", { type: "navigate", url: `view-source:${SITE}` }, false, false],
    ["go to about:blank", { type: "navigate", url: "about:blank" }, false, false],
    ["activate own", { type: "tab", action: "activate", id: "own" }, true, true],
    ["activate popup", { type: "tab", action: "activate", id: "popup" }, true, true],
    ["activate other", { type: "tab", action: "activate", id: "other" }, false, false],
    ["activate none", { type: "tab", action: "activate" }, false, false],
    ["close own", { type: "tab", action: "close", id: "own" }, false, false],
    ["close popup", { type: "tab", action: "close", id: "popup" }, true, true],
    ["close other", { type: "tab", action: "close", id: "other" }, false, false],
    ["new tab", { type: "tab", action: "new" }, false, false],
    ["new tab with an id", { type: "tab", action: "new", id: "own" }, false, false],
    ["take control", { type: "takeControl" }, false, false],
    ["something new", { type: "something-new" } as unknown as ViewerMessage, false, false],
  ];
  it.each(TABLE)("%s", (_name, m, inFront, elsewhere) => {
    expect(refused(RUN, at(true), m) === null).toBe(inFront);
    expect(refused(RUN, at(false), m) === null).toBe(elsewhere);
    expect(refused(ALL, at(false), m)).toBeNull();
  });

  it.each([
    ["F12", key("F12", "F12")],
    ["Ctrl+Shift+I", key("I", "KeyI", 2 | 8)],
    ["Ctrl+Shift+J", key("J", "KeyJ", 2 | 8)],
    ["Ctrl+Shift+C", key("C", "KeyC", 2 | 8)],
    ["Ctrl+U", key("u", "KeyU", 2)],
    ["Ctrl+O", key("o", "KeyO", 2)],
    ["Ctrl+S", key("s", "KeyS", 2)],
    ["Ctrl+P", key("p", "KeyP", 2)],
    ["Ctrl+N", key("n", "KeyN", 2)],
    ["Ctrl+T", key("t", "KeyT", 2)],
    ["Ctrl+Shift+T", key("T", "KeyT", 2 | 8)],
    ["Meta+U", key("u", "KeyU", 4)],
    ["another letter on the U key, with Ctrl", key("г", "KeyU", 2)],
    ["Ctrl with a key named U on another code", key("u", "KeyF", 2)],
  ])("doesn't pass on %s", (_name, k) => {
    expect(opensBrowserUi(k)).toBe(true);
    expect(refused(RUN, at(true), k)).toBe("that key isn't passed on");
  });

  it.each([
    ["u", key("u", "KeyU")],
    ["Ctrl+A", key("a", "KeyA", 2)],
    ["Ctrl+C", key("c", "KeyC", 2)],
    ["Shift+I", key("I", "KeyI", 8)],
    ["Enter", key("Enter", "Enter")],
  ])("passes on %s", (_name, k) => {
    expect(opensBrowserUi(k)).toBe(false);
  });

  it.each([
    ["Ctrl+V", key("v", "KeyV", 2)],
    ["Ctrl+Shift+V", key("V", "KeyV", 2 | 8)],
    ["Meta+V", key("v", "KeyV", 4)],
    ["Ctrl+Alt+V", key("v", "KeyV", 1 | 2)],
    ["another letter on the V key, with Ctrl", key("м", "KeyV", 2)],
    ["Ctrl with a key named V on another code", key("v", "KeyF", 2)],
    ["Shift+Insert", key("Insert", "Insert", 8)],
    ["Ctrl+Shift+Insert", key("Insert", "Insert", 2 | 8)],
    ["Shift with a key named Insert on another code", key("Insert", "Numpad0", 8)],
    ["Shift with another key on the Insert code", key("a", "Insert", 8)],
    ["the Paste key", key("Paste", "Paste")],
    ["a key named Paste on another code", key("Paste", "KeyQ")],
    ["another key on the Paste code", key("q", "Paste")],
  ])("doesn't pass on %s, which pastes", (_name, k) => {
    expect(pastes(k)).toBe(true);
    expect(refused(RUN, at(true), k)).toBe("that key isn't passed on");
    expect(refused(RUN, at(true), { ...k, event: "up" })).toBe("that key isn't passed on");
    expect(refused(ALL, at(true), k)).toBeNull();
  });

  it.each([
    ["v", key("v", "KeyV")],
    ["Shift+V", key("V", "KeyV", 8)],
    ["Insert", key("Insert", "Insert")],
    ["Ctrl+Insert, which copies", key("Insert", "Insert", 2)],
  ])("passes on %s", (_name, k) => {
    expect(pastes(k)).toBe(false);
    expect(refused(RUN, at(true), k)).toBeNull();
  });

  it.each(["down", "up", "move"] as const)("doesn't pass on the middle mouse button (%s), which pastes", (event) => {
    const middle: ViewerMessage = { ...mouse, type: "mouse", event, button: "middle" };
    expect(refused(RUN, at(true), middle)).toBe("the middle button isn't passed on");
    expect(refused(ALL, at(true), middle)).toBeNull();
    expect(refused(RUN, at(true), { ...middle, button: "right" })).toBeNull();
  });
});
