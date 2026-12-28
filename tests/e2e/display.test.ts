/**
 * End-to-end tests of display modes (`headless` and `window`) with real Chrome, live view input/frames/downloads/uploads,
 * covered-window painting, and server restart + reattach. Each file owns its own Xvfb, home folder, and test site.
 */
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type FixtureSite, startFixtureSite } from "@baton/fixture-site";
import { type RunningServer, runInit, startServer, startXvfb, type Xvfb } from "@baton/server";
import type { Client, LiveDownload, LiveMessage, ViewerMessage } from "@baton/shared";
import { localClient } from "@baton/shared/socket";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { missingPrerequisite, stopWatchdog } from "./helpers.ts";

const missing = missingPrerequisite();
if (missing) console.warn(`skipping the display-mode end-to-end tests: ${missing}`);

const PASSWORD = "a long password";

const alive = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

type LiveConn = {
  ws: WebSocket;
  frames: Buffer[];
  messages: LiveMessage[];
  downloads: () => LiveDownload[];
  send: (msg: ViewerMessage) => void;
  close: () => Promise<void>;
};

async function openLive(serverUrl: string, cookie: string, profile: string, hold: string): Promise<LiveConn> {
  const wsUrl = `${serverUrl.replace(/^http/, "ws")}/api/live/${encodeURIComponent(profile)}?hold=${encodeURIComponent(hold)}`;
  const frames: Buffer[] = [];
  const messages: LiveMessage[] = [];
  let latestDownloads: LiveDownload[] = [];
  // Node 24's built-in undici WebSocket accepts `{ headers }` as its second argument.
  const ws = new WebSocket(wsUrl, { headers: { cookie, origin: serverUrl } } as unknown as string[]);
  ws.binaryType = "arraybuffer";

  ws.addEventListener("message", (event) => {
    if (event.data instanceof ArrayBuffer) {
      frames.push(Buffer.from(event.data));
      return;
    }
    const msg = JSON.parse(String(event.data)) as LiveMessage;
    messages.push(msg);
    if (msg.type === "downloads") latestDownloads = msg.downloads;
  });

  await new Promise<void>((resolve, reject) => {
    ws.addEventListener("open", () => resolve(), { once: true });
    ws.addEventListener("error", (e) => reject(new Error(`live WebSocket failed: ${String(e)}`)), { once: true });
  });

  return {
    ws,
    frames,
    messages,
    downloads: () => latestDownloads,
    send: (msg) => ws.send(JSON.stringify(msg)),
    close: () =>
      new Promise<void>((resolve) => {
        if (ws.readyState === WebSocket.CLOSED) return resolve();
        ws.addEventListener("close", () => resolve(), { once: true });
        ws.close();
      }),
  };
}

function clickAt(live: LiveConn, x: number, y: number) {
  live.send({ type: "mouse", event: "move", x, y, button: "none", clicks: 0, modifiers: 0 });
  live.send({ type: "mouse", event: "down", x, y, button: "left", clicks: 1, modifiers: 0 });
  live.send({ type: "mouse", event: "up", x, y, button: "left", clicks: 1, modifiers: 0 });
}

/** Runs a JS expression on the first page target over raw CDP (avoids Playwright overriding Chrome's download behavior). */
async function cdpEval<T>(port: number, expression: string): Promise<T> {
  const targets = (await (await fetch(`http://127.0.0.1:${port}/json/list`)).json()) as {
    type: string;
    webSocketDebuggerUrl?: string;
  }[];
  const wsUrl = targets.find((t) => t.type === "page")?.webSocketDebuggerUrl;
  if (!wsUrl) throw new Error("no page target");
  const ws = new WebSocket(wsUrl);
  await new Promise<void>((resolve, reject) => {
    ws.addEventListener("open", () => resolve(), { once: true });
    ws.addEventListener("error", (e) => reject(new Error(`CDP failed: ${String(e)}`)), { once: true });
  });
  try {
    const reply = await new Promise<{ result?: { value?: T }; exceptionDetails?: unknown }>((resolve, reject) => {
      ws.addEventListener("message", (event) => {
        const msg = JSON.parse(String(event.data)) as { id?: number; result?: { result?: { value?: T }; exceptionDetails?: unknown } };
        if (msg.id === 1) resolve(msg.result ?? {});
      });
      ws.addEventListener("error", (e) => reject(new Error(`CDP error: ${String(e)}`)), { once: true });
      ws.send(JSON.stringify({ id: 1, method: "Runtime.evaluate", params: { expression, returnByValue: true } }));
    });
    if (reply.exceptionDetails) throw new Error(`CDP eval threw: ${JSON.stringify(reply.exceptionDetails)}`);
    return reply.result?.value as T;
  } finally {
    ws.close();
  }
}

/** Where to click an element. Waits for the page's first paint: until then nobody can see it, and Chrome drops clicks. */
async function centerOf(port: number, selector: string): Promise<{ x: number; y: number }> {
  await expect.poll(() => cdpEval<number>(port, "performance.getEntriesByType('paint').length"), { timeout: 15_000 }).toBeGreaterThan(0);
  const box = await cdpEval<{ x: number; y: number } | null>(
    port,
    `(() => {
      const el = document.querySelector(${JSON.stringify(selector)});
      if (!el) return null;
      const r = el.getBoundingClientRect();
      return { x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2) };
    })()`,
  );
  if (!box) throw new Error(`element ${selector} not found`);
  return box;
}

describe.skipIf(missing !== null)("display modes with real browsers", () => {
  let home: string;
  let site: FixtureSite;
  let server: RunningServer;
  let client: Client;
  let xvfb: Xvfb;
  let cookie: string;
  const savedDisplay = process.env.DISPLAY;
  const savedWayland = process.env.WAYLAND_DISPLAY;

  const start = async () => {
    server = await startServer({ home, host: "127.0.0.1", port: 0, sweepIntervalMs: 60 * 60 * 1000 });
    client = localClient(join(home, "baton.sock"));
    const res = await fetch(`${server.url}/api/session`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-baton-web": "1" },
      body: JSON.stringify({ password: PASSWORD }),
    });
    expect(res.ok).toBe(true);
    cookie = res.headers.get("set-cookie")?.split(";")[0] ?? "";
    expect(cookie).toContain("baton_session=");
  };

  beforeAll(async () => {
    home = await mkdtemp(join(tmpdir(), "baton-display-e2e-"));
    xvfb = await startXvfb();
    process.env.DISPLAY = `:${xvfb.display}`;
    delete process.env.WAYLAND_DISPLAY;
    site = await startFixtureSite();
    await runInit({ home, host: "127.0.0.1", port: 4700, password: PASSWORD });
    await start();
    await client.call("groups.create", { body: { name: "team" } });
    await client.call("profiles.create", { body: { name: "acct-a", group: "team" } });
    await client.call("profiles.create", { body: { name: "acct-b", group: "team" } });
  }, 30_000);

  afterEach(async () => {
    for (const b of (await client?.call("browsers.list").catch(() => [])) ?? []) {
      await client.call("browser.close", { params: { name: b.profile }, query: { force: true } }).catch(() => {});
    }
  });

  afterAll(async () => {
    for (const b of (await client?.call("browsers.list").catch(() => [])) ?? []) {
      await client.call("browser.close", { params: { name: b.profile }, query: { force: true } }).catch(() => {});
    }
    await server?.stop();
    await stopWatchdog(home);
    xvfb?.stop();
    await site?.stop();
    await rm(home, { recursive: true, force: true });
    if (savedDisplay === undefined) delete process.env.DISPLAY;
    else process.env.DISPLAY = savedDisplay;
    if (savedWayland === undefined) delete process.env.WAYLAND_DISPLAY;
    else process.env.WAYLAND_DISPLAY = savedWayland;
  }, 60_000);

  async function exerciseMode(mode: "headless" | "window") {
    await client.call("settings.patch", { body: { set: { displayMode: mode } } });
    const { browser: opened, holderId } = await client.call("browser.open", { params: { name: "acct-a" }, body: {} });
    expect(opened.state).toBe("open");
    expect(opened.display).toBeNull();
    const port = opened.port ?? 0;

    const live = await openLive(server.url, cookie, "acct-a", holderId);
    try {
      // Wait for control and an initial JPEG screencast frame.
      await expect.poll(() => live.frames.length, { timeout: 15_000 }).toBeGreaterThan(0);
      expect(live.frames[0]?.subarray(0, 2)).toEqual(Buffer.from([0xff, 0xd8]));

      // Navigate, click, and type through the live view to sign in.
      live.send({ type: "navigate", url: `${site.url}/login` });
      await expect
        .poll(
          () => {
            const tab = [...live.messages]
              .reverse()
              .find((m): m is Extract<LiveMessage, { type: "tabs" }> => m.type === "tabs")
              ?.tabs.find((t) => t.active);
            return tab?.url ?? "";
          },
          { timeout: 15_000 },
        )
        .toBe(`${site.url}/login`);

      const userPos = await centerOf(port, "#username");
      clickAt(live, userPos.x, userPos.y);
      live.send({ type: "paste", text: "demo" });
      const passPos = await centerOf(port, "#password");
      clickAt(live, passPos.x, passPos.y);
      live.send({ type: "paste", text: "demo123" });
      const submitPos = await centerOf(port, "button");
      clickAt(live, submitPos.x, submitPos.y);

      await expect
        .poll(
          () => {
            const tab = [...live.messages]
              .reverse()
              .find((m): m is Extract<LiveMessage, { type: "tabs" }> => m.type === "tabs")
              ?.tabs.find((t) => t.active);
            return tab?.url ?? "";
          },
          { timeout: 15_000 },
        )
        .toBe(`${site.url}/dashboard`);

      // Download a file via live view click and fetch it back through the download endpoint.
      live.send({ type: "navigate", url: `${site.url}/download` });
      await expect
        .poll(
          () => {
            const tab = [...live.messages]
              .reverse()
              .find((m): m is Extract<LiveMessage, { type: "tabs" }> => m.type === "tabs")
              ?.tabs.find((t) => t.active);
            return tab?.url ?? "";
          },
          { timeout: 15_000 },
        )
        .toBe(`${site.url}/download`);
      const dlPos = await centerOf(port, "#first");
      clickAt(live, dlPos.x, dlPos.y);
      await expect.poll(() => live.downloads().find((d) => d.state === "completed"), { timeout: 15_000 }).toBeTruthy();
      const finished = live.downloads().find((d) => d.state === "completed");
      expect(finished?.filename).toBe("report.txt");
      const saved = await fetch(`${server.url}/api/live/acct-a/downloads/${encodeURIComponent(finished?.id ?? "")}`, {
        headers: { cookie, origin: server.url },
      });
      const savedText = await saved.text();
      expect(saved.status, savedText).toBe(200);
      expect(savedText.length).toBeGreaterThan(0);

      // In headless mode, also verify file upload through the live view file chooser.
      if (mode === "headless") {
        await cdpEval(port, `document.body.innerHTML = '<input id="up" type="file" style="width:200px;height:40px" />'`);
        const upPos = await centerOf(port, "#up");
        clickAt(live, upPos.x, upPos.y);
        await expect.poll(() => live.messages.some((m) => m.type === "fileChooser" && m.chooser !== null), { timeout: 10_000 }).toBe(true);
        live.send({ type: "files", files: [{ name: "note.txt", base64: Buffer.from("hello upload").toString("base64") }] });
        await expect
          .poll(() => cdpEval<string>(port, `document.querySelector('#up')?.files?.[0]?.name ?? ''`), { timeout: 10_000 })
          .toBe("note.txt");
      }

      // In window mode, cover acct-a with a second full-size window on the same Xvfb and prove frames keep arriving.
      if (mode === "window") {
        const covering = await client.call("browser.open", { params: { name: "acct-b" }, body: {} });
        expect(covering.browser.display).toBeNull();
        try {
          const beforeCount = live.frames.length;
          const beforeFrame = live.frames.at(-1);
          await cdpEval(
            port,
            `document.body.innerHTML = '<div style="width:100vw;height:100vh;background:#c0362c;color:#fff;font-size:64px">COVERED PAINT</div>'`,
          );
          await expect
            .poll(
              () => {
                if (live.frames.length <= beforeCount) return false;
                const latest = live.frames.at(-1);
                return Boolean(latest && beforeFrame && !latest.equals(beforeFrame));
              },
              { timeout: 10_000 },
            )
            .toBe(true);
        } finally {
          await client.call("browser.close", { params: { name: "acct-b" } });
        }
      }
    } finally {
      await live.close();
    }

    // Restart the server and verify reattach preserves the browser with display: null.
    await server.stop();
    expect(alive(opened.pid ?? 0)).toBe(true);
    await start();
    const listAfter = await client.call("browsers.list");
    expect(listAfter).toHaveLength(1);
    expect(listAfter[0]).toMatchObject({ profile: "acct-a", pid: opened.pid, display: null });
    expect((await client.call("events.list")).map((e) => e.type)).toContain("browser.reattached");

    // Close cleanly and verify exit.
    await client.call("browser.close", { params: { name: "acct-a" } });
    await expect.poll(() => alive(opened.pid ?? 0), { timeout: 10_000 }).toBe(false);
  }

  it("opens, drives live view, downloads, uploads, restarts and closes in headless mode", async () => {
    await exerciseMode("headless");
  }, 60_000);

  it("opens, drives live view, downloads, keeps painting while covered, restarts and closes in window mode", async () => {
    await exerciseMode("window");
  }, 60_000);
});
