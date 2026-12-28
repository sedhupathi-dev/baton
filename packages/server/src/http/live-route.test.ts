import { type FileHandle, mkdir, open, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ApiError, type ViewerMessage } from "@baton/shared";
import { Hono } from "hono";
import type { WSContext, WSEvents } from "hono/ws";
import { expect, it } from "vitest";
import type { WebSocket } from "ws";
import type { Watching } from "../live/hub.ts";
import { addLiveRoute } from "./live-route.ts";
import { LOCAL_ENV } from "./web-auth.ts";

type Deps = Parameters<typeof addLiveRoute>[1];
const tick = () => new Promise((r) => setTimeout(r, 0));
const paste = (text: string): ViewerMessage => ({ type: "paste", text });

it("passes on every message in order, also those that come while the first ones are handled", async () => {
  let events: WSEvents<WebSocket> = {};
  let joined = (_: Watching) => {};
  const app = new Hono();
  addLiveRoute(app, {
    audit: { record: async () => {}, attempt: async () => {} },
    auth: {} as Deps["auth"],
    remoteApi: async () => false,
    hub: { join: () => new Promise<Watching>((resolve) => (joined = resolve)), watched: () => 0 } as Deps["hub"],
    // Instead of a WebSocket: the test plays the connection.
    upgradeWebSocket: ((create: (c: unknown) => WSEvents<WebSocket>) => (c: { text: (t: string) => Response }) => {
      events = create(c);
      return c.text("upgraded");
    }) as unknown as Deps["upgradeWebSocket"],
  });
  expect((await app.request("/api/live/acct-a", {}, LOCAL_ENV)).status).toBe(200);
  const ws = { send: () => {}, close: () => {} } as unknown as WSContext<WebSocket>;
  const receive = (m: ViewerMessage) => events.onMessage?.(new MessageEvent("message", { data: JSON.stringify(m) }), ws);

  const handled: string[] = [];
  let finishFirst = () => {};
  events.onOpen?.(new Event("open"), ws);
  void receive(paste("1"));
  void receive(paste("2"));
  await tick();
  joined({
    handle: (m) => {
      handled.push(m.type === "paste" ? m.text : m.type);
      return handled.length === 1 ? new Promise<void>((resolve) => (finishFirst = resolve)) : Promise.resolve();
    },
    leave: () => {},
  });
  await tick();
  void receive(paste("3")); // the first is still being handled
  finishFirst();
  await tick();
  void receive(paste("4"));
  await tick();
  expect(handled).toEqual(["1", "2", "3", "4"]);
});

it("serves only finished session downloads and safely streams hostile names", async () => {
  const dir = join(tmpdir(), `baton-live-route-${process.pid}-${Date.now()}`);
  await mkdir(dir, { recursive: true });
  const path = join(dir, "report.txt");
  const racePath = join(dir, "removed-after-open.txt");
  await writeFile(path, "same bytes");
  await writeFile(racePath, "complete bytes from the open handle");
  let raceHandle: FileHandle | undefined;
  let directoryHandle: FileHandle | undefined;
  const app = new Hono();
  app.onError((error, c) =>
    error instanceof ApiError
      ? c.json({ error: error.code, message: error.message }, error.status)
      : c.json({ error: "unknown", message: error.message }, 500),
  );
  addLiveRoute(app, {
    audit: { record: async () => {}, attempt: async () => {} },
    auth: { check: async () => null } as unknown as Deps["auth"],
    remoteApi: async () => false,
    hub: {
      join: async () => ({ handle: async () => {}, leave: () => {} }),
      watched: () => 0,
      download: async (_name, id) =>
        id === "done" || id === "emoji" || id === "race" || id === "removed" || id === "directory"
          ? {
              id,
              filename:
                id === "emoji"
                  ? `${"a".repeat(254)}😀`
                  : id === "race"
                    ? "race.txt"
                    : id === "removed"
                      ? "removed.txt"
                      : id === "directory"
                        ? "directory"
                        : "../../evil\r\nreport.txt",
              receivedBytes: 10,
              totalBytes: 10,
              state: "completed",
              startedAt: "2026-12-26T00:00:00.000Z",
              path: id === "race" ? racePath : id === "removed" ? join(dir, "already-removed.txt") : id === "directory" ? dir : path,
            }
          : id === "busy"
            ? {
                id,
                filename: "busy.bin",
                receivedBytes: 1,
                totalBytes: 2,
                state: "in_progress",
                startedAt: "2026-12-26T00:00:00.000Z",
                path,
              }
            : null,
    } as Deps["hub"],
    openDownload: async (filePath) => {
      const handle = await open(filePath);
      if (filePath === racePath) {
        raceHandle = handle;
        await rm(filePath);
      }
      if (filePath === dir) directoryHandle = handle;
      return handle;
    },
    upgradeWebSocket: ((_create: (c: unknown) => WSEvents<WebSocket>) => (c: { text: (t: string) => Response }) =>
      c.text("upgraded")) as unknown as Deps["upgradeWebSocket"],
  });

  expect((await app.request("/api/live/acct-a/downloads/missing", {}, { transport: "network" })).status).toBe(401);
  const done = await app.request("/api/live/acct-a/downloads/done", {}, LOCAL_ENV);
  expect(done.status).toBe(200);
  expect(await done.text()).toBe("same bytes");
  expect(done.headers.get("x-content-type-options")).toBe("nosniff");
  expect(done.headers.get("content-disposition")).toContain("attachment;");
  expect(done.headers.get("content-disposition")).not.toContain("\r");
  const emoji = await app.request("/api/live/acct-a/downloads/emoji", {}, LOCAL_ENV);
  expect(emoji.status).toBe(200);
  expect(emoji.headers.get("content-disposition")).toContain(`${"a".repeat(254)}%F0%9F%98%80`);
  const raced = await app.request("/api/live/acct-a/downloads/race", {}, LOCAL_ENV);
  expect(raced.status).toBe(200);
  expect(await raced.text()).toBe("complete bytes from the open handle");
  await expect(raceHandle?.stat()).rejects.toThrow();
  const removed = await app.request("/api/live/acct-a/downloads/removed", {}, LOCAL_ENV);
  expect(removed.status).toBe(404);
  expect(await removed.json()).toMatchObject({ message: "this download has been cleaned up" });
  const directory = await app.request("/api/live/acct-a/downloads/directory", {}, LOCAL_ENV);
  expect(directory.status).toBe(404);
  await expect(directoryHandle?.stat()).rejects.toThrow();
  expect((await app.request("/api/live/acct-a/downloads/busy", {}, LOCAL_ENV)).status).toBe(409);
  expect((await app.request("/api/live/acct-a/downloads/missing", {}, LOCAL_ENV)).status).toBe(404);
  await rm(dir, { recursive: true, force: true });
});
