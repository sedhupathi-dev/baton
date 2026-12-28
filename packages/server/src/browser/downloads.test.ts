import { MAX_LIVE_DOWNLOADS } from "@baton/shared";
import { describe, expect, it, vi } from "vitest";
import type { CdpConnection } from "../live/cdp.ts";
import { downloadFolders, downloadList } from "./downloads.ts";

function fakeConnections() {
  const sent: { port: number; method: string; params: unknown }[] = [];
  const closers: (() => void)[] = [];
  const eventListeners = new Map<string, Set<(params: unknown, sessionId: string | undefined) => void>>();
  let connects = 0;
  let closed = 0;
  let failNextSend = false;
  const connect = async (port: number): Promise<CdpConnection> => {
    connects++;
    if (port === 0) throw new Error("no browser on port 0");
    const listeners: (() => void)[] = [];
    const fireClose = () => {
      for (const l of listeners) l();
    };
    closers.push(fireClose);
    return {
      send: async (method, params) => {
        sent.push({ port, method, params });
        if (failNextSend) {
          failNextSend = false;
          throw new Error("download setup failed");
        }
        return {} as never;
      },
      on: (event, listener) => {
        const key = String(event);
        const set = eventListeners.get(key) ?? new Set();
        set.add(listener as (params: unknown, sessionId: string | undefined) => void);
        eventListeners.set(key, set);
        return () => set.delete(listener as (params: unknown, sessionId: string | undefined) => void);
      },
      onClose: (l) => void listeners.push(l),
      close: () => {
        closed++;
        fireClose();
      },
    };
  };
  return {
    connect,
    sent,
    closers,
    connects: () => connects,
    closed: () => closed,
    failNextSend: () => {
      failNextSend = true;
    },
    emit(event: string, params: unknown) {
      for (const listener of eventListeners.get(event) ?? []) listener(params, undefined);
    },
  };
}

describe("downloadFolders", () => {
  it("sets the folder over one kept connection per browser", async () => {
    const f = fakeConnections();
    const folders = downloadFolders(f.connect);
    await folders.claim(9001, "/b/downloads/acct-a");
    await folders.claim(9001, "/b/downloads/acct-a");
    await folders.claim(9002, "/b/downloads/acct-b");
    expect(f.connects()).toBe(2);
    expect(f.sent).toEqual([
      {
        port: 9001,
        method: "Browser.setDownloadBehavior",
        params: { behavior: "allowAndName", downloadPath: "/b/downloads/acct-a", eventsEnabled: true },
      },
      {
        port: 9001,
        method: "Browser.setDownloadBehavior",
        params: { behavior: "allowAndName", downloadPath: "/b/downloads/acct-a", eventsEnabled: true },
      },
      {
        port: 9002,
        method: "Browser.setDownloadBehavior",
        params: { behavior: "allowAndName", downloadPath: "/b/downloads/acct-b", eventsEnabled: true },
      },
    ]);
    folders.stop();
    await expect.poll(f.closed).toBe(2);
  });

  it("connects again after the browser closed, or after a failed connect", async () => {
    const f = fakeConnections();
    const folders = downloadFolders(f.connect);
    await folders.claim(9001, "/d");
    f.closers[0]?.();
    await folders.claim(9001, "/d");
    expect(f.connects()).toBe(2);
    await expect(folders.claim(0, "/d")).rejects.toThrow(/no browser/);
    await expect(folders.claim(0, "/d")).rejects.toThrow(/no browser/);
    expect(f.connects()).toBe(4);
  });

  it("drops state when the browser is gone and when a first setup fails", async () => {
    const f = fakeConnections();
    const folders = downloadFolders(f.connect);
    const watched = await folders.watch(9001, "/downloads/old");
    const oldId = "12345678-1234-4234-8234-123456789abc";
    f.emit("Browser.downloadWillBegin", {
      frameId: "tab-a",
      guid: oldId,
      url: "https://app.example.com/report",
      suggestedFilename: "report.txt",
    });

    folders.forget(9001);
    const replacement = await folders.watch(9001, "/downloads/new");
    expect(replacement.snapshot()).toEqual([]);
    expect(folders.lookup(9001, oldId)).toBeNull();
    expect(watched.snapshot()).toHaveLength(1);

    f.failNextSend();
    await expect(folders.claim(9002, "/downloads/failed")).rejects.toThrow("download setup failed");
    await folders.claim(9002, "/downloads/retry");
    expect(f.connects()).toBe(4);
    folders.stop();
  });

  it("retains tracked history if only Baton's CDP connection drops", async () => {
    const f = fakeConnections();
    const folders = downloadFolders(f.connect);
    const watch = await folders.watch(9001, "/downloads/acct-a");
    const id = "12345678-1234-4234-8234-123456789abc";
    f.emit("Browser.downloadWillBegin", {
      frameId: "tab-a",
      guid: id,
      url: "https://app.example.com/report",
      suggestedFilename: "report.txt",
    });

    f.closers[0]?.();
    expect(folders.lookup(9001, id)?.filename).toBe("report.txt");
    const reconnected = await folders.watch(9001, "/downloads/acct-a");
    expect(reconnected.snapshot()).toHaveLength(1);
    expect(watch.snapshot()).toHaveLength(1);
    folders.stop();
  });
});

describe("downloadList", () => {
  it("tracks progress, unknown sizes, completion, failure and cancellation", () => {
    const list = downloadList("/tmp/downloads", () => new Date("2026-12-26T00:00:00.000Z"));
    const ids = [
      "12345678-1234-4234-8234-123456789abc",
      "22345678-1234-4234-8234-123456789abc",
      "32345678-1234-4234-8234-123456789abc",
      "42345678-1234-4234-8234-123456789abc",
    ];
    const [one, two, three, four] = ids;
    if (!one || !two || !three || !four) throw new Error("test IDs missing");
    list.began(one, "../upload-listing.csv");
    list.progress(one, { receivedBytes: 12, totalBytes: 100, state: "inProgress" });
    expect(list.snapshot()[0]).toMatchObject({
      id: one,
      filename: "upload-listing.csv",
      receivedBytes: 12,
      totalBytes: 100,
      state: "in_progress",
    });

    list.began(two, "unknown.bin");
    list.progress(two, { receivedBytes: 7, totalBytes: 0, state: "inProgress" });
    list.began(three, "failed.txt");
    list.progress(three, { receivedBytes: 0, totalBytes: 0, state: "failed", error: "network" });
    list.began(four, "cancelled.txt");
    list.progress(four, { receivedBytes: 2, totalBytes: 2, state: "canceled" });
    list.progress(one, { receivedBytes: 100, totalBytes: 100, state: "completed" });

    expect(list.snapshot()).toHaveLength(4);
    expect(list.lookup(one)).toMatchObject({ state: "completed", path: `/tmp/downloads/${one}` });
    expect(list.lookup(two)).toMatchObject({ totalBytes: null, state: "in_progress" });
    expect(list.lookup(three)).toMatchObject({ state: "failed", error: "network" });
    expect(list.lookup(four)).toMatchObject({ state: "cancelled" });
    expect(() => list.began("../outside", "invalid.txt")).toThrow("invalid download id");
  });

  it("truncates filenames by whole Unicode characters", () => {
    const list = downloadList("/tmp/downloads");
    const id = "12345678-1234-4234-8234-123456789abc";
    const filename = `${"a".repeat(254)}😀`;
    expect(list.began(id, filename).filename).toBe("a".repeat(254));
    expect(encodeURIComponent(list.lookup(id)?.filename ?? "")).toBe("a".repeat(254));
  });

  it("caps history by evicting the oldest finished entry first, then oldest in-progress", () => {
    const list = downloadList("/tmp/downloads");
    const guid = (index: number) => `00000000-0000-4000-8000-${index.toString(16).padStart(12, "0")}`;
    const finishedId = guid(1);
    list.began(finishedId, "finished.txt");
    list.progress(finishedId, { receivedBytes: 1, totalBytes: 1, state: "completed" });
    for (let i = 2; i <= MAX_LIVE_DOWNLOADS; i++) list.began(guid(i), "pending.txt");
    list.began(guid(MAX_LIVE_DOWNLOADS + 1), "newest.txt");
    expect(list.snapshot()).toHaveLength(MAX_LIVE_DOWNLOADS);
    expect(list.lookup(finishedId)).toBeNull();
    expect(list.lookup(guid(2))).not.toBeNull();

    const allActive = downloadList("/tmp/downloads");
    for (let i = 1; i <= MAX_LIVE_DOWNLOADS + 1; i++) allActive.began(guid(i), "pending.txt");
    expect(allActive.snapshot()).toHaveLength(MAX_LIVE_DOWNLOADS);
    expect(allActive.lookup(guid(1))).toBeNull();
    expect(allActive.lookup(guid(2))).not.toBeNull();
    expect(allActive.lookup(guid(MAX_LIVE_DOWNLOADS + 1))).not.toBeNull();
  });
});

it("tracks browser-level download events before and between live viewers", async () => {
  const f = fakeConnections();
  const folders = downloadFolders(f.connect);
  const firstView = await folders.watch(9001, "/b/downloads/acct-a");
  const firstGuid = "12345678-1234-4234-8234-123456789abc";
  const secondGuid = "87654321-4321-4321-8321-cba987654321";
  f.emit("Browser.downloadWillBegin", {
    frameId: "tab-a",
    guid: firstGuid,
    url: "https://app.example.com/report",
    suggestedFilename: "report.txt",
  });
  f.emit("Browser.downloadProgress", { guid: firstGuid, receivedBytes: 11, totalBytes: 11, state: "completed" });
  const firstItem = firstView.lookup(firstGuid);
  expect(firstItem).toMatchObject({
    filename: "report.txt",
    state: "completed",
    path: `/b/downloads/acct-a/${firstGuid}`,
  });
  expect(folders.lookup(9001, firstGuid)).toEqual(firstItem);

  const duplicate = "report.txt";
  f.emit("Browser.downloadWillBegin", {
    frameId: "tab-a",
    guid: secondGuid,
    url: "https://app.example.com/report?second=1",
    suggestedFilename: duplicate,
  });
  expect(firstView.snapshot()).toHaveLength(2);
  expect(firstView.lookup(secondGuid)?.path).toBe(`/b/downloads/acct-a/${secondGuid}`);

  const laterView = await folders.watch(9001, "/b/downloads/acct-a");
  expect(laterView.snapshot()).toHaveLength(2);
  expect(laterView.lookup(firstGuid)?.filename).toBe("report.txt");
  folders.stop();
});

it("throttles byte-progress broadcasts but publishes state changes immediately", async () => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date("2026-12-26T00:00:00.000Z"));
  const f = fakeConnections();
  const folders = downloadFolders(f.connect);
  try {
    const watch = await folders.watch(9001, "/downloads/acct-a");
    const listener = vi.fn();
    watch.subscribe(listener);
    const id = "12345678-1234-4234-8234-123456789abc";
    f.emit("Browser.downloadWillBegin", {
      frameId: "tab-a",
      guid: id,
      url: "https://app.example.com/report",
      suggestedFilename: "report.txt",
    });
    expect(listener).toHaveBeenCalledTimes(1);

    f.emit("Browser.downloadProgress", { guid: id, receivedBytes: 1, totalBytes: 10, state: "inProgress" });
    f.emit("Browser.downloadProgress", { guid: id, receivedBytes: 2, totalBytes: 10, state: "inProgress" });
    expect(listener).toHaveBeenCalledTimes(2);
    vi.advanceTimersByTime(250);
    f.emit("Browser.downloadProgress", { guid: id, receivedBytes: 3, totalBytes: 10, state: "inProgress" });
    expect(listener).toHaveBeenCalledTimes(3);
    f.emit("Browser.downloadProgress", { guid: id, receivedBytes: 10, totalBytes: 10, state: "completed" });
    expect(listener).toHaveBeenCalledTimes(4);
  } finally {
    folders.stop();
    vi.useRealTimers();
  }
});
