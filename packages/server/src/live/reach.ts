/**
 * What one viewer of a live view may see and do. Everything about that is decided here, and nothing else in `live/`
 * asks who a viewer is. Closed by default: a message or tab this doesn't know isn't sent and isn't accepted.
 */
import type { LiveControl, LiveMessage, ViewerMessage } from "@baton/shared";
import { isHttpUrl } from "../runs/agent-urls.ts";
import { keyCode, normalizeUrl } from "./input.ts";

/**
 * `all`: the whole browser. `run`: only the tabs of one waiting run, which `user` holds by `claim`.
 */
export type Reach = { kind: "all" } | { kind: "run"; run: string; user: string; claim: string };

/** What is asked of a viewer before there's a claim: who they would be. */
export type Entry = { kind: "all" } | { kind: "run"; user: string; run?: string };

/** What reach needs to know about a tab. */
export type ReachTab = {
  /** The address shown for it. */
  url: string;
  /** What the browser says about the tab itself; for `view-source:` only this tells. */
  infoUrl?: string | undefined;
  /** Where it's on its way to. */
  goingUrl?: string | undefined;
  /** The tabs (or frames) that opened it. */
  openers?: readonly string[] | undefined;
};

/** A page from the web (or a blank one): not a file, not the browser's own pages or tools. */
export function onWeb(url: string): boolean {
  // "": a new tab that has nothing yet.
  if (url === "" || url === "about:blank" || url.startsWith("about:blank#")) return true;
  return isHttpUrl(url.startsWith("blob:") ? url.slice("blob:".length) : url);
}

const tabOnWeb = (t: ReachTab) => [t.url, t.infoUrl ?? t.url, t.goingUrl ?? t.url].every(onWeb);

/** Whether a tab that appeared belongs with these: only if one of them opened it. */
export const openedBy = (tab: ReachTab, members: ReadonlySet<string>): boolean => (tab.openers ?? []).some((o) => members.has(o));

/**
 * Adds to a run's tabs every tab that one of them opened, however many steps away. `others` are tabs known to be
 * another run's: those never count.
 */
export function addOpened(members: Set<string>, tabs: ReadonlyMap<string, ReachTab>, others: ReadonlySet<string>): void {
  for (let size = -1; size !== members.size; ) {
    size = members.size;
    for (const [id, tab] of tabs) if (!others.has(id) && openedBy(tab, members)) members.add(id);
  }
}

/** Whether this viewer may see (and touch) a tab. `members`: the tabs of the run in their reach. */
export function inReach(reach: Reach, id: string | null, tab: ReachTab | undefined, members: ReadonlySet<string>): boolean {
  if (reach.kind === "all") return true;
  return reach.kind === "run" && id !== null && tab !== undefined && members.has(id) && tabOnWeb(tab);
}

/** What's remembered of each run's tabs and downloads, for as long as the browser is open. */
export type RunMemory = {
  /** The tabs that belong with a run. */
  members: (run: string) => Set<string>;
  forgetTab: (id: string) => void;
  runTab: Map<string, string>;
  /** Downloads that started in a run's tabs while this user held it. */
  downloads: Map<string, { run: string; user: string }>;
  runs: () => Iterable<Set<string>>;
};

export function runMemory(): RunMemory {
  const tabs = new Map<string, Set<string>>();
  return {
    members(run) {
      const found = tabs.get(run) ?? new Set<string>();
      tabs.set(run, found);
      return found;
    },
    forgetTab(id) {
      for (const set of tabs.values()) set.delete(id);
    },
    runTab: new Map(),
    downloads: new Map(),
    runs: () => tabs.values(),
  };
}

export const ownsDownload = (reach: Reach, record: { run: string; user: string } | undefined): boolean =>
  reach.kind === "all" || (reach.kind === "run" && record?.run === reach.run && record.user === reach.user);

/** The tab whose controller decides for this one: a tab a run's tab opened is held along with the run. */
export const controlledBy = (reach: Reach, target: string | null, runTab: string | undefined, inside: boolean): string | null =>
  reach.kind === "run" && inside ? (runTab ?? null) : target;

/** A run's holder controls nothing that isn't their run's: not the free tabs, not another run's. */
export const heldOnly = (reach: Reach, c: LiveControl): LiveControl =>
  reach.kind === "all" || c.run === reach.run ? c : { you: false, by: { kind: "nobody", name: null }, run: reach.run };

/** A failure in words. Errors of the server's own system name its files, which a run's holder isn't told. */
export const failure = (reach: Reach, e: Error): string => (reach.kind !== "all" && "code" in e ? "that didn't work" : e.message);

export type View = {
  /** The tab in front is in this viewer's reach. */
  front: boolean;
  tab: (id: string) => boolean;
  download: (id: string) => boolean;
  /** The run's own tab. */
  runTab: string | null;
};

export const ELSEWHERE = "another tab is in front";

/** What of a message this viewer is sent, or null for nothing. */
export function outgoing(reach: Reach, view: View, m: LiveMessage): LiveMessage | null {
  if (reach.kind === "all") return m;
  const front = view.front ? m : null;
  switch (m.type) {
    case "viewers":
    case "error":
    case "closed":
    case "elsewhere":
      return m;
    case "screen":
    case "control":
      return front;
    // "Couldn't copy" says nothing about any page; text does.
    case "selection":
      return "failed" in m ? m : front;
    // Emptying what was shown before is always fine.
    case "page":
      return view.front || (!m.loading && m.goingTo === null && !m.failed) ? m : null;
    case "dialog":
      return m.dialog === null ? m : front;
    case "fileChooser":
      return m.chooser === null ? m : front;
    case "select":
      return m.select === null ? m : front;
    case "tabs":
      return { type: "tabs", tabs: m.tabs.filter((t) => view.tab(t.id)).map((t) => (t.id === view.runTab ? { ...t, own: true } : t)) };
    case "downloads":
      return { type: "downloads", downloads: m.downloads.filter((d) => view.download(d.id)) };
    default:
      return null;
  }
}

/** Modifier bits: Ctrl 2, Meta 4. */
const CTRL_OR_META = 2 | 4;
const F12 = 123;
/** With Ctrl (or Meta): source, open, save, print, new tab or window, history, downloads, developer tools. */
const BROWSER_KEYS = new Set([..."UOSPNTHJ"].map((c) => c.charCodeAt(0)));
/** With Ctrl+Shift: developer tools. */
const TOOL_KEYS = new Set([..."IJC"].map((c) => c.charCodeAt(0)));

/** Keys that open the browser's own pages or tools. */
export function opensBrowserUi(k: { key: string; code: string; modifiers: number }): boolean {
  const codes = codesOf(k);
  if (k.key === "F12" || k.code === "F12" || codes.includes(F12)) return true;
  if ((k.modifiers & CTRL_OR_META) === 0) return false;
  const shift = (k.modifiers & 8) !== 0;
  return codes.some((c) => BROWSER_KEYS.has(c) || (shift && TOOL_KEYS.has(c)));
}

/** What Chrome acts on is the key code; the physical key counts too. */
const codesOf = (k: { key: string; code: string }) => [keyCode(k.key, k.code), keyCode("", k.code)];
const INSERT = 45;
const V = "V".charCodeAt(0);

/**
 * Keys that paste what's on the browser machine's clipboard, which may be what someone else copied in another tab.
 * (Pasted text of the viewer's own comes as a `paste` message.)
 */
export function pastes(k: { key: string; code: string; modifiers: number }): boolean {
  if (k.key === "Paste" || k.code === "Paste") return true;
  const codes = codesOf(k);
  if ((k.modifiers & 8) !== 0 && (k.key === "Insert" || k.code === "Insert" || codes.includes(INSERT))) return true;
  return (k.modifiers & CTRL_OR_META) !== 0 && codes.includes(V);
}

/** Whether a viewer may make the tab in front go to this address (also: back or forward to it). */
export const mayVisit = (reach: Reach, url: string): boolean => reach.kind === "all" || isHttpUrl(url);

export type Situation = {
  /** The tab in front is in this viewer's reach. */
  front: boolean;
  tab: (id: string) => boolean;
  /** The run's own tab. */
  runTab: string | null;
};

/** Why a message from this viewer is refused, or null if it's accepted (control of the tab is checked besides). */
export function refused(reach: Reach, s: Situation, m: ViewerMessage): string | null {
  if (reach.kind === "all") return null;
  const front = s.front ? null : ELSEWHERE;
  const no = "that isn't possible while you only have this run";
  switch (m.type) {
    case "claims":
      return null;
    case "mouse":
      // It pastes the X selection, whatever was last selected in any tab.
      return front ?? (m.button === "middle" ? "the middle button isn't passed on" : null);
    case "wheel":
    case "paste":
    case "dialog":
    case "files":
    case "select":
    case "copy":
    case "history":
      return front;
    case "key":
      return front ?? (opensBrowserUi(m) || pastes(m) ? "that key isn't passed on" : null);
    case "navigate":
      return front ?? (mayVisit(reach, normalizeUrl(m.url)) ? null : "only http and https addresses can be opened");
    case "tab":
      if (m.action === "new" || m.id === undefined) return no;
      if (!s.tab(m.id)) return "that tab isn't one of the run's";
      if (m.action === "close" && m.id === s.runTab) return "the run's own tab can't be closed";
      return m.action === "activate" || m.action === "close" ? null : no;
    default:
      return no;
  }
}
