import { join } from "node:path";
import { ApiError, type ViewerMessage } from "@baton/shared";
import type { DownloadEntry, DownloadFolders } from "../browser/downloads.ts";
import type { BrowserManager } from "../browser/manager.ts";
import { browserWsUrl, type CdpConnection, connectCdp } from "./cdp.ts";
import type { TabOwner } from "./control.ts";
import { type Claims, claimGate, type NewViewer } from "./gate.ts";
import { type Entry, ownsDownload, type RunMemory, runMemory } from "./reach.ts";
import { type LiveSession, liveSession, type Viewer } from "./session.ts";

export type LiveHubDeps = {
  browsers: Pick<BrowserManager, "list" | "join" | "touch">;
  /** Opens a CDP connection to the browser on this debugging port. */
  connect?: (port: number) => Promise<CdpConnection>;
  /** Folder for files handed to page file pickers; one subfolder per profile. */
  uploadsDir: string;
  /** Where a profile's browser saves downloads, by profile id. */
  downloadsDir?: (profileName: string) => Promise<string>;
  /** Shared tracker owned by the browser manager's CDP connection. */
  downloadFolders?: Pick<DownloadFolders, "watch" | "lookup">;
  /** How often a watching viewer keeps its hold alive. */
  touchEveryMs?: number;
  onError?: (context: string, error: unknown) => void;
  /** The run owning a tab of a profile's browser (control of the live view follows it). */
  ownerOf?: (profile: string, targetId: string) => Promise<TabOwner | null>;
  /** Who holds which run. Without it, nobody who needs a claim gets a view. */
  claims?: Claims;
  /** How long a viewer who needs a claim has to name one. */
  claimWithinMs?: number;
};

export type Watching = { handle: (m: ViewerMessage) => Promise<void>; leave: () => void };

/** Connects viewers to live sessions: one session per watched browser, shared by everyone watching it. */
export function liveHub({
  browsers,
  connect = async (port) => connectCdp(await browserWsUrl(port)),
  uploadsDir,
  downloadsDir = async (name) => join(uploadsDir, name, "downloads"),
  downloadFolders,
  touchEveryMs = 60_000,
  onError,
  ownerOf,
  claims,
  claimWithinMs,
}: LiveHubDeps) {
  /** One session per watched browser. The port tells browsers apart: a reopened browser gets a new session. */
  const sessions = new Map<string, { port: number; session: Promise<LiveSession> }>();

  /** Which tabs and downloads belong to which run, per profile, for as long as its browser is the same. */
  const memories = new Map<string, { port: number; memory: RunMemory }>();
  function memoryOf(name: string, port: number): RunMemory {
    const found = memories.get(name);
    if (found?.port === port) return found.memory;
    const memory = runMemory();
    memories.set(name, { port, memory });
    return memory;
  }

  function sessionFor(name: string, port: number): Promise<LiveSession> {
    const existing = sessions.get(name);
    if (existing?.port === port) return existing.session;
    // A session for an earlier browser of this profile whose end we haven't seen yet: end it now.
    if (existing) void existing.session.then((s) => s.end("the browser was reopened")).catch(() => {});
    const created: Promise<LiveSession> = (async () => {
      const downloadsPath = await downloadsDir(name);
      const downloadWatch = await downloadFolders?.watch(port, downloadsPath);
      const session = liveSession({
        cdp: await connect(port),
        uploadDir: join(uploadsDir, name),
        ...(downloadWatch ? { downloadWatch } : {}),
        onEnd: () => {
          if (sessions.get(name)?.session === created) sessions.delete(name);
        },
        ...(onError ? { onError } : {}),
        ...(ownerOf ? { ownerOf: (targetId: string) => ownerOf(name, targetId) } : {}),
        memory: memoryOf(name, port),
      });
      await session.start();
      return session;
    })();
    sessions.set(name, { port, session: created });
    created.catch(() => {
      if (sessions.get(name)?.session === created) sessions.delete(name);
    });
    return created;
  }

  async function watch(name: string, viewer: Viewer, holderId?: string): Promise<Watching> {
    const browser = (await browsers.list()).find((b) => b.profile === name);
    if (browser?.state !== "open" || browser.port === null)
      throw new ApiError("not_found", `the browser of ${name} isn't open; open it first`);
    const hold = holderId && browser.holders.some((h) => h.id === holderId) ? holderId : await browsers.join(name);
    const session = await sessionFor(name, browser.port);
    // Not let in (their claim went meanwhile): nothing to keep open for them.
    if (!(await session.addViewer(viewer))) return { handle: async () => {}, leave: () => {} };
    try {
      await browsers.touch(name, hold);
    } catch (e) {
      // Nobody would be left to take them out again.
      session.removeViewer(viewer);
      throw e;
    }
    // Watching keeps the browser open; after the viewer leaves, the hold ends after manualIdleMin.
    const timer = setInterval(() => void browsers.touch(name, hold).catch(() => {}), touchEveryMs);
    let left = false;
    return {
      handle: (m) => session.handle(m, viewer),
      leave() {
        if (left) return;
        left = true;
        clearInterval(timer);
        session.removeViewer(viewer);
      },
    };
  }

  return {
    /** Starts watching a profile's open browser. `holderId` is the hold from opening it, if the viewer has one. */
    async join(name: string, viewer: NewViewer, holderId?: string): Promise<Watching> {
      const { entry, ...rest } = viewer;
      if (entry.kind === "all") return watch(name, { ...rest, reach: entry }, holderId);
      return claimGate({
        profile: name,
        user: entry.user,
        run: entry.run,
        viewer: rest,
        claims,
        join: (v) => watch(name, v),
        ...(claimWithinMs !== undefined ? { withinMs: claimWithinMs } : {}),
        ...(onError ? { onError } : {}),
      });
    },
    /** How many browsers are being watched right now. */
    watched: () => sessions.size,
    /** A finished or running download of a profile's browser, if this viewer may have it. */
    async download(name: string, id: string, entry: Entry = { kind: "all" }) {
      if (entry.kind !== "all") {
        const record = memories.get(name)?.memory.downloads.get(id);
        const port = (await browsers.list()).find((b) => b.profile === name)?.port;
        if (!record || memories.get(name)?.port !== port || !(await claims?.heldBy(record.run, entry.user))) return null;
        if (entry.run !== undefined && record.run !== entry.run) return null;
        if (!ownsDownload({ kind: "run", run: record.run, user: entry.user, claim: "" }, record)) return null;
      }
      if (downloadFolders) {
        const browser = (await browsers.list()).find((b) => b.profile === name);
        if (!browser || browser.port === null) return null;
        return downloadFolders.lookup(browser.port, id);
      }
      const found = sessions.get(name);
      if (!found) return null;
      return (await found.session).download(id);
    },
  };
}
export type LiveHub = {
  join: (name: string, viewer: NewViewer, holderId?: string) => Promise<Watching>;
  watched: () => number;
  download?: (name: string, id: string, entry?: Entry) => Promise<DownloadEntry | null>;
};
