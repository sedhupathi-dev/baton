import { basename, join } from "node:path";
import { type LiveDownload, MAX_LIVE_DOWNLOADS } from "@baton/shared";
import type { CdpConnection } from "../live/cdp.ts";

const PROGRESS_BROADCAST_INTERVAL_MS = 250;

/**
 * Keeps each browser's downloads in its profile's folder.
 *
 * Chrome has one download folder per browser, set over CDP (`Browser.setDownloadBehavior`). Every Playwright
 * connection sets it when it connects (runs and page commands all name the profile's folder), and when the
 * connection that set it last disconnects, Chrome goes back to its own default folder, even while other runs are
 * still connected. So baton keeps a connection of its own to each browser and sets the folder from there whenever
 * another connection may have taken it over: after a run connects, and after a run or page command ends. While
 * baton's connection set it last, nobody else's disconnect resets it.
 */
export type DownloadFolders = {
  /** Sets the browser's download folder through baton's own connection (opened on first use, kept). */
  claim: (port: number, dir: string) => Promise<void>;
  /** Ensures download tracking is active and returns the browser's persistent-in-memory download list. */
  watch: (port: number, dir: string) => Promise<DownloadWatch>;
  /** Finds an item while its browser is still open, even if nobody is watching the live view. */
  lookup: (port: number, id: string) => DownloadEntry | null;
  /** Drops in-memory history and closes Baton's connection after the browser is gone. */
  forget: (port: number) => void;
  /** Closes baton's connections (the server is stopping). */
  stop: () => void;
};

export type DownloadUpdate = {
  downloads: LiveDownload[];
  began?: { frameId: string; id?: string };
};

export type DownloadWatch = {
  snapshot: () => LiveDownload[];
  lookup: (id: string) => DownloadEntry | null;
  subscribe: (listener: (update: DownloadUpdate) => void) => () => void;
};

export function downloadFolders(
  connect: (port: number) => Promise<CdpConnection>,
  onError: (context: string, error: unknown) => void = () => {},
): DownloadFolders {
  const open = new Map<number, Promise<CdpConnection>>();
  const states = new Map<
    number,
    {
      dir: string;
      list: ReturnType<typeof downloadList>;
      listeners: Set<(update: DownloadUpdate) => void>;
      attached?: CdpConnection;
      detach?: () => void;
      lastProgressBroadcastAt: number;
    }
  >();

  function stateFor(port: number, dir: string) {
    let state = states.get(port);
    if (!state) {
      state = { dir, list: downloadList(dir), listeners: new Set(), lastProgressBroadcastAt: Number.NEGATIVE_INFINITY };
      states.set(port, state);
    } else if (state.dir !== dir) {
      throw new Error(`browser on port ${port} already has a different downloads folder`);
    }
    return state;
  }

  function connection(port: number): Promise<CdpConnection> {
    const existing = open.get(port);
    if (existing) return existing;
    const made = connect(port);
    const forget = () => {
      if (open.get(port) === made) open.delete(port);
    };
    open.set(port, made);
    // A closed or failed connection is retried on the next claim; history remains until forget().
    made.then((c) => c.onClose(forget), forget);
    return made;
  }

  function forget(port: number) {
    const state = states.get(port);
    state?.detach?.();
    state?.listeners.clear();
    states.delete(port);
    const pending = open.get(port);
    if (pending) {
      open.delete(port);
      void pending.then(
        (c) => c.close(),
        () => {},
      );
    }
  }

  async function ensureClaim(port: number, dir: string) {
    const existed = states.has(port);
    let createdState: ReturnType<typeof stateFor> | undefined;
    try {
      const state = stateFor(port, dir);
      createdState = state;
      const c = await connection(port);
      if (states.get(port) !== state) throw new Error(`browser on port ${port} closed while setting up downloads`);
      if (state.attached !== c) {
        state.detach?.();
        const publish = (update: DownloadUpdate) => {
          for (const listener of state.listeners) listener(update);
        };
        const removeBegin = c.on("Browser.downloadWillBegin", ({ guid, suggestedFilename, frameId }) => {
          try {
            state.list.began(guid, suggestedFilename);
            publish({ downloads: state.list.snapshot(), began: { frameId, id: guid } });
          } catch (error) {
            onError("tracking a browser download", error);
          }
        });
        const removeProgress = c.on("Browser.downloadProgress", (progress) => {
          const stateChanged = state.list.progress(progress.guid, {
            receivedBytes: progress.receivedBytes,
            totalBytes: progress.totalBytes,
            state: progress.state,
          });
          if (stateChanged === null) return;
          const now = performance.now();
          if (stateChanged || now - state.lastProgressBroadcastAt >= PROGRESS_BROADCAST_INTERVAL_MS) {
            state.lastProgressBroadcastAt = now;
            publish({ downloads: state.list.snapshot() });
          }
        });
        state.attached = c;
        state.detach = () => {
          removeBegin();
          removeProgress();
          delete state?.attached;
        };
        c.onClose(() => {
          if (state.attached === c) state.detach?.();
        });
      }
      await c.send("Browser.setDownloadBehavior", { behavior: "allowAndName", downloadPath: dir, eventsEnabled: true });
      return state;
    } catch (error) {
      if (!existed && createdState && states.get(port) === createdState) forget(port);
      throw error;
    }
  }

  return {
    async claim(port, dir) {
      await ensureClaim(port, dir);
    },
    async watch(port, dir) {
      const state = await ensureClaim(port, dir);
      return {
        snapshot: () => state.list.snapshot(),
        lookup: (id) => state.list.lookup(id),
        subscribe(listener) {
          state.listeners.add(listener);
          return () => state.listeners.delete(listener);
        },
      };
    },
    lookup(port, id) {
      return states.get(port)?.list.lookup(id) ?? null;
    },
    forget,
    stop() {
      for (const c of open.values())
        c.then(
          (x) => x.close(),
          () => {},
        );
      open.clear();
      for (const state of states.values()) {
        state.detach?.();
        state.listeners.clear();
      }
      states.clear();
    },
  };
}

export type DownloadEntry = LiveDownload & { path: string };

export function downloadList(dir: string, now = () => new Date()) {
  const items = new Map<string, DownloadEntry>();

  const safeFilename = (name: string): string => {
    const base = basename(name.replace(/\\/g, "/")).trim();
    if (!base || base === "." || base === "..") return "download";
    let safe = "";
    for (const char of base) {
      const code = char.charCodeAt(0);
      const printable = code < 32 || code === 127 ? "_" : char;
      if (safe.length + printable.length > 255) break;
      safe += printable;
    }
    return safe || "download";
  };

  return {
    began(guid: string, filename: string): LiveDownload {
      if (!/^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/i.test(guid)) {
        throw new Error("the browser sent an invalid download id");
      }
      const safe = safeFilename(filename);
      const item: DownloadEntry = {
        id: guid,
        filename: safe,
        receivedBytes: 0,
        totalBytes: null,
        state: "in_progress",
        startedAt: now().toISOString(),
        path: join(dir, guid),
      };
      items.delete(guid);
      while (items.size >= MAX_LIVE_DOWNLOADS) {
        let oldestFinished: string | undefined;
        for (const [id, entry] of items) {
          if (entry.state !== "in_progress") {
            oldestFinished = id;
            break;
          }
        }
        const oldest = oldestFinished ?? items.keys().next().value;
        if (oldest === undefined) break;
        items.delete(oldest);
      }
      items.set(guid, item);
      return item;
    },
    progress(
      guid: string,
      change: {
        receivedBytes: number;
        totalBytes: number;
        state: "inProgress" | "completed" | "canceled" | "in_progress" | "failed";
        error?: string;
      },
    ) {
      const item = items.get(guid);
      if (!item) return null;
      const previousState = item.state;
      item.receivedBytes = Math.max(0, change.receivedBytes);
      item.totalBytes = change.totalBytes > 0 ? change.totalBytes : null;
      item.state =
        change.state === "completed"
          ? "completed"
          : change.state === "canceled"
            ? "cancelled"
            : change.state === "failed"
              ? "failed"
              : "in_progress";
      item.error = change.error ?? null;
      return item.state !== previousState;
    },
    snapshot(): LiveDownload[] {
      return [...items.values()].map(({ path: _path, ...item }) => item).reverse();
    },
    lookup(id: string): DownloadEntry | null {
      return items.get(id) ?? null;
    },
  };
}
