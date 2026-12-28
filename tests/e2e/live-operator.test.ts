/**
 * The live view of an operator, with a real Chrome: they see and touch the tabs of the run they hold, and nothing
 * else of the profile's browser. Everything their WebSocket is sent is recorded; the other tab has a marker word in
 * its title, address and page, and is one plain colour.
 */
import { mkdtemp, rm } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import { hostname, tmpdir } from "node:os";
import { join } from "node:path";
import { type RunningServer, runInit, startServer } from "@baton/server";
import { type Client, type LiveMessage, type Tab, type ViewerMessage, WEB_REQUEST_HEADER } from "@baton/shared";
import { localClient } from "@baton/shared/socket";
import { type Browser, chromium } from "playwright-core";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { missingPrerequisite, stopWatchdog, testDisplay } from "./helpers.ts";

// Operators need a team licence: the server under test trusts a key pair made here.
const keys = await vi.hoisted(async () => (await import("@baton/server/testing")).testLicenceKeys());
vi.mock("../../packages/server/src/licence/public-keys.ts", () => ({ LICENCE_PUBLIC_KEYS: keys.publicKeys }));

// Real browsers on a shared machine: patient, except where the time is the point.
vi.setConfig({ expect: { poll: { timeout: 30_000 } } });
/** A view is checked every 2 s; this leaves room for a busy machine. */
const ENDS_WITHIN = 5000;

const WORD = "zanzibar";
const PASSWORD = "a made up password";

const page = (title: string, colour: string, body = "") => `<!doctype html><title>${title}</title>
<style>html,body{margin:0;height:100%;background:${colour}} a,button,input{position:absolute;left:20px;width:300px;height:40px;background:#fff}
#tick{position:absolute;right:0;bottom:0;width:4px;height:4px}</style>
<div id=tick></div><script>let n=0;setInterval(()=>{tick.style.background=n++%2?"#000":"#fff"},100)</script>${body}`;

/** The run's pages are green, the other tab's is magenta. */
const RUN_PAGE = page(
  "Run page",
  "#00ff00",
  `<a id=blank href=/popup target=_blank style=top:20px>open in a new tab</a>
   <button id=pop onclick="window.open('/popup2')" style=top:80px>pop up</button>
   <input id=box style=top:140px>
   <a id=file href="file:///etc/hostname" style=top:200px>a file</a>
   <a id=get href=/report download style=top:260px>download</a>`,
);
const SECRET_PAGE = page(`${WORD} inbox`, "#ff00ff", `<h1>${WORD}</h1><a href=/report download=${WORD}.txt id=get>download</a>`);

let server: RunningServer;
let api: Client;
let site: Server;
let siteUrl: string;
let home: string;
let screen: Awaited<ReturnType<typeof testDisplay>>;
let serverUrl: string;
let decoder: Browser;

type Live = {
  messages: LiveMessage[];
  texts: string[];
  frames: Buffer[];
  send: (m: ViewerMessage) => void;
  last: <T extends LiveMessage["type"]>(t: T) => Extract<LiveMessage, { type: T }> | undefined;
  tabs: () => Tab[];
  closed: () => boolean;
  close: () => void;
};

async function openLive(cookie: string, profile = "acct-a", query = ""): Promise<Live> {
  const ws = new WebSocket(`${serverUrl.replace(/^http/, "ws")}/api/live/${profile}${query}`, {
    headers: { cookie, origin: serverUrl },
  } as unknown as string[]);
  ws.binaryType = "arraybuffer";
  const messages: LiveMessage[] = [];
  const texts: string[] = [];
  const frames: Buffer[] = [];
  let closed = false;
  ws.addEventListener("message", (e) => {
    if (e.data instanceof ArrayBuffer) return void frames.push(Buffer.from(e.data));
    texts.push(String(e.data));
    messages.push(JSON.parse(String(e.data)) as LiveMessage);
  });
  ws.addEventListener("close", () => (closed = true));
  await new Promise<void>((resolve, reject) => {
    ws.addEventListener("open", () => resolve(), { once: true });
    ws.addEventListener("error", () => reject(new Error("the live view didn't open")), { once: true });
  });
  const last = <T extends LiveMessage["type"]>(t: T) =>
    messages.filter((m) => m.type === t).at(-1) as Extract<LiveMessage, { type: T }> | undefined;
  return {
    messages,
    texts,
    frames,
    send: (m) => ws.send(JSON.stringify(m)),
    last,
    tabs: () => last("tabs")?.tabs ?? [],
    closed: () => closed,
    close: () => ws.close(),
  };
}

const click = (live: Live, x: number, y: number) => {
  for (const event of ["move", "down", "up"] as const) {
    const held = event !== "move";
    live.send({ type: "mouse", event, x, y, button: held ? "left" : "none", clicks: held ? 1 : 0, modifiers: 0 });
  }
};

/** The average colour of each picture, as "green", "magenta", "white" or "other". */
async function colours(frames: Buffer[]): Promise<Set<string>> {
  const p = decoder.contexts()[0]?.pages()[0] ?? (await decoder.newPage());
  const found = await p.evaluate(
    async (all) => {
      const names: string[] = [];
      for (const data of all) {
        const image = await createImageBitmap(await (await fetch(`data:image/jpeg;base64,${data}`)).blob());
        const canvas = new OffscreenCanvas(32, 32);
        const g = canvas.getContext("2d") as OffscreenCanvasRenderingContext2D;
        g.drawImage(image, 0, 0, 32, 32);
        const d = g.getImageData(0, 0, 32, 32).data;
        let magenta = 0;
        let green = 0;
        let white = 0;
        for (let i = 0; i < d.length; i += 4) {
          const [r, gr, b] = [d[i] ?? 0, d[i + 1] ?? 0, d[i + 2] ?? 0];
          if (r > 180 && gr < 90 && b > 180) magenta++;
          else if (r < 90 && gr > 180 && b < 90) green++;
          else if (r > 230 && gr > 230 && b > 230) white++;
        }
        names.push(magenta > 8 ? "magenta" : green > 400 ? "green" : white > 900 ? "white" : "other");
      }
      return names;
    },
    frames.map((f) => f.toString("base64")),
  );
  return new Set(found);
}

/** Nothing of the other tab was ever sent. */
async function neverSaw(live: Live): Promise<void> {
  const text = live.texts.join("\n");
  expect(text.toLowerCase()).not.toContain(WORD);
  expect(text).not.toContain(hostname());
  expect([...(await colours(live.frames))]).not.toContain("magenta");
}

async function cookieOf(user: string): Promise<string> {
  const res = await fetch(`${serverUrl}/api/session`, {
    method: "POST",
    headers: { "content-type": "application/json", [WEB_REQUEST_HEADER]: "1" },
    body: JSON.stringify({ user, password: PASSWORD }),
  });
  const cookie = res.headers.get("set-cookie")?.split(";")[0];
  if (!cookie) throw new Error(`could not sign in: ${res.status} ${await res.text()}`);
  return cookie;
}

async function asUser<T>(cookie: string, path: string, body: unknown = {}): Promise<T> {
  const res = await fetch(`${serverUrl}${path}`, {
    method: "POST",
    headers: { cookie, "content-type": "application/json", [WEB_REQUEST_HEADER]: "1" },
    body: JSON.stringify(body),
  });
  if (!res.ok) throw new Error(`${path}: ${res.status} ${await res.text()}`);
  return (await res.json()) as T;
}

const claim = async (cookie: string, run: string) =>
  (await asUser<{ claimId: string }>(cookie, `/api/runs/${run}/claim`, { as: "someone" })).claimId;

/** A manual run of a profile that waits for someone, on the run's page. */
async function waitingRun(profile = "acct-a"): Promise<string> {
  const run = await api.call("runs.manual", { body: { profile, url: `${siteUrl}/run` } });
  await expect
    .poll(async () => (await api.call("runs.get", { params: { id: run.id } })).status, { timeout: 60_000 })
    .toBe("needs_takeover");
  return run.id;
}

/** The port of acct-a's browser. */
async function port(): Promise<number> {
  const open = (await api.call("browsers.list")).find((b) => b.profile === "acct-a");
  if (!open?.port) throw new Error("acct-a has no open browser");
  return open.port;
}

/** Opens a tab and brings it to the front, as something outside the live view would. */
async function openTab(url: string): Promise<void> {
  const res = await fetch(`http://127.0.0.1:${await port()}/json/new?${encodeURI(url)}`, { method: "PUT" });
  const { id } = (await res.json()) as { id: string };
  await fetch(`http://127.0.0.1:${await port()}/json/activate/${id}`);
}

/** One command to the tab with this id, over raw CDP (Playwright would take over the download folder). */
async function command(id: string, method: string, params: Record<string, unknown>): Promise<void> {
  const ws = new WebSocket(`ws://127.0.0.1:${await port()}/devtools/page/${id}`);
  await new Promise<void>((resolve, reject) => {
    ws.addEventListener("open", () => resolve(), { once: true });
    ws.addEventListener("error", () => reject(new Error("CDP failed")), { once: true });
  });
  await new Promise<void>((resolve) => {
    ws.addEventListener("message", (e) => (JSON.parse(String(e.data)) as { id?: number }).id === 1 && resolve());
    ws.send(JSON.stringify({ id: 1, method, params }));
  });
  ws.close();
}

const pause = (ms: number) => new Promise((r) => setTimeout(r, ms));
/** Waits until the server has stopped switching tabs: a viewer is sent nothing new for a while. */
async function quiet(live: Live): Promise<void> {
  for (let seen = -1; seen !== live.messages.length; ) {
    seen = live.messages.length;
    await pause(1500);
  }
}
const runTab = (live: Live) => live.tabs().find((t) => t.url.endsWith("/run"));
const titles = (live: Live) => live.tabs().map((t) => t.title);
const paths = (live: Live) => live.tabs().map((t) => (URL.canParse(t.url) ? new URL(t.url).pathname : t.url));
const idOf = (live: Live, title: string) => {
  const tab = live.tabs().find((t) => t.title === title);
  if (!tab) throw new Error(`no tab ${title} among ${titles(live).join(", ")}`);
  return tab.id;
};

const missing = missingPrerequisite();

describe.skipIf(missing)("an operator's live view, with real Chrome", { timeout: 120_000 }, () => {
  let olive: string;
  let otto: string;
  let admin: string;

  beforeAll(async () => {
    home = await mkdtemp(join(tmpdir(), "baton-operator-e2e-"));
    screen = await testDisplay();
    decoder = await chromium.launch({ channel: "chrome" });
    site = createServer((req, res) => {
      if (req.url?.startsWith("/report")) {
        res.writeHead(200, { "content-type": "text/plain", "content-disposition": "attachment; filename=report.txt" });
        return void res.end("a report");
      }
      res.setHeader("content-type", "text/html");
      const path = req.url ?? "";
      res.end(path.includes(WORD) ? SECRET_PAGE : path.startsWith("/popup") ? page(`Popup ${path.slice(6) || "1"}`, "#00ff00") : RUN_PAGE);
    });
    await new Promise<void>((r) => site.listen(0, "127.0.0.1", r));
    const address = site.address();
    siteUrl = `http://127.0.0.1:${typeof address === "object" ? address?.port : 0}`;
    await runInit({ home, host: "127.0.0.1", port: 4700, password: PASSWORD });
    server = await startServer({ home, host: "127.0.0.1", port: 0, sweepIntervalMs: 60 * 60 * 1000, display: screen.display });
    serverUrl = server.url;
    api = localClient(join(home, "baton.sock"));
    await api.call("licence.set", { body: { key: keys.licence() } });
    for (const name of ["olive", "otto"]) await api.call("users.create", { body: { name, role: "operator", password: PASSWORD } });
    await api.call("groups.create", { body: { name: "team" } });
    await api.call("profiles.create", { body: { name: "acct-a", group: "team" } });
    await api.call("profiles.create", { body: { name: "acct-b", group: "team" } });
    olive = await cookieOf("olive");
    otto = await cookieOf("otto");
    admin = await cookieOf("admin");
  }, 90_000);

  async function stopRuns() {
    for (const r of (await api?.call("runs.list").catch(() => null))?.runs ?? []) {
      if (["queued", "running", "needs_takeover"].includes(r.status)) await api.call("runs.stop", { params: { id: r.id } }).catch(() => {});
    }
  }
  afterEach(stopRuns);

  afterAll(async () => {
    await stopRuns();
    for (const b of (await api?.call("browsers.list").catch(() => [])) ?? []) {
      await api.call("browser.close", { params: { name: b.profile }, query: { force: true } }).catch(() => {});
    }
    await server?.stop();
    await stopWatchdog(home);
    screen?.stop();
    await decoder?.close();
    site?.close();
    await rm(home, { recursive: true, force: true });
  }, 90_000);

  it("shows and lets them touch only the tabs of the run they hold", async () => {
    const run = await waitingRun();
    const claimId = await claim(olive, run);
    // A tab that was open before anyone watched, and is in front.
    await openTab(`${siteUrl}/${WORD}`);
    const boss = await openLive(admin);
    await expect.poll(() => titles(boss)).toContain(`${WORD} inbox`);
    boss.send({ type: "tab", action: "activate", id: idOf(boss, `${WORD} inbox`) });
    await pause(500);

    // Joining with another tab in front.
    const live = await openLive(olive);
    await pause(700);
    expect(live.texts).toEqual([]);
    expect(live.frames).toEqual([]);
    live.send({ type: "claims", claims: [claimId] });
    await expect.poll(() => live.last("elsewhere")).toBeDefined();
    await expect.poll(() => titles(live)).toEqual(["Run page"]);
    expect(live.tabs()[0]?.active).toBe(false);
    // What they do now reaches nothing.
    click(live, 100, 40);
    live.send({ type: "key", event: "down", key: "a", code: "KeyA", modifiers: 0 });
    await expect.poll(() => live.last("error")?.message).toBe("another tab is in front");

    live.send({ type: "tab", action: "activate", id: runTab(live)?.id ?? "" });
    await expect.poll(() => live.last("control")?.control.you).toBe(true);
    await expect.poll(async () => [...(await colours(live.frames))]).toContain("green");

    // An admin changes tabs back and forth while they watch.
    for (let i = 0; i < 8; i++) {
      boss.send({ type: "tab", action: "activate", id: idOf(boss, i % 2 ? "Run page" : `${WORD} inbox`) });
      await pause(i < 4 ? 400 : 40);
    }
    // The quick ones are still queued in the server; input sent meanwhile would reach a tab on its way out.
    await quiet(live);
    await expect.poll(() => runTab(live)?.active).toBe(true);

    // A link to a new tab and a pop-up, opened from the run's tab, are theirs.
    click(live, 100, 40);
    await expect.poll(() => paths(live)).toContain("/popup");
    live.send({ type: "tab", action: "activate", id: runTab(live)?.id ?? "" });
    await expect.poll(() => runTab(live)?.active).toBe(true);
    await pause(500);
    click(live, 100, 100);
    await expect.poll(() => paths(live)).toContain("/popup2");
    await expect.poll(() => live.last("control")?.control).toMatchObject({ you: true, run });
    live.send({ type: "tab", action: "close", id: live.tabs().find((t) => t.url.endsWith("/popup2"))?.id ?? "" });
    await expect.poll(() => paths(live)).not.toContain("/popup2");
    live.send({ type: "tab", action: "close", id: runTab(live)?.id ?? "" });
    await expect.poll(() => live.last("error")?.message).toBe("the run's own tab can't be closed");

    // A tab an admin opens meanwhile isn't theirs. (From their own tab: the run's is the operator's to act in.)
    // The pauses let the server finish attaching: what's typed during a switch is refused.
    boss.send({ type: "tab", action: "activate", id: idOf(boss, `${WORD} inbox`) });
    await expect.poll(() => boss.tabs().find((t) => t.active)?.title).toBe(`${WORD} inbox`);
    await pause(700);
    const before = boss.tabs().length;
    boss.send({ type: "tab", action: "new" });
    await expect.poll(() => boss.tabs().length).toBe(before + 1);
    await pause(700);
    boss.send({ type: "navigate", url: `${siteUrl}/${WORD}/later` });
    await expect.poll(() => paths(boss).filter((p) => p.startsWith(`/${WORD}`))).toHaveLength(2);
    await pause(500);
    expect(paths(live).sort()).toEqual(["/popup", "/run"]);
    const theirs = boss.tabs().find((t) => t.active)?.id ?? "";
    const open = boss.tabs().length;
    live.send({ type: "tab", action: "activate", id: theirs });
    live.send({ type: "tab", action: "close", id: theirs });
    live.send({ type: "tab", action: "new" });
    live.send({ type: "takeControl" });
    await pause(500);
    expect(boss.tabs()).toHaveLength(open);
    live.send({ type: "tab", action: "activate", id: runTab(live)?.id ?? "" });
    await expect.poll(() => runTab(live)?.active).toBe(true);
    await pause(500);

    // Addresses that aren't the web: by address, by link and by key.
    for (const url of ["file:///etc/hostname", "chrome://settings", `view-source:${siteUrl}/run`]) {
      const before = live.messages.length;
      live.send({ type: "navigate", url });
      await expect.poll(() => live.messages.slice(before).find((m) => m.type === "error")).toBeDefined();
    }
    click(live, 100, 220);
    for (const [key, code, modifiers] of [
      ["u", "KeyU", 2],
      ["o", "KeyO", 2],
      ["F12", "F12", 0],
      ["I", "KeyI", 10],
    ] as const) {
      live.send({ type: "key", event: "down", key, code, modifiers });
      live.send({ type: "key", event: "up", key, code, modifiers });
    }
    await pause(700);
    expect(live.tabs().find((t) => t.active)?.url).toBe(`${siteUrl}/run`);

    // The run's tab goes elsewhere (as a script or the machine's owner could take it): not theirs until it's back.
    const own = runTab(live)?.id ?? "";
    for (const url of ["file:///etc/hostname", "chrome://settings", `view-source:${siteUrl}/run`]) {
      const before = live.messages.length;
      const frames = live.frames.length;
      await command(own, "Page.navigate", { url });
      await expect.poll(() => live.messages.slice(before).find((m) => m.type === "elsewhere")).toBeDefined();
      await pause(700);
      for (const m of live.messages.slice(before)) {
        if (m.type === "tabs") expect(m.tabs.every((t) => t.url.startsWith(siteUrl))).toBe(true);
      }
      // The empty picture, and nothing after it.
      expect([...(await colours(live.frames.slice(frames)))].filter((c) => c === "magenta")).toEqual([]);
      expect(live.frames.at(-1)?.length).toBeLessThan(1000);
      await command(own, "Page.navigate", { url: `${siteUrl}/run` });
      await expect.poll(() => paths(live)).toContain("/run");
    }

    // Downloads: those of their tabs, not the others'.
    live.send({ type: "tab", action: "activate", id: runTab(live)?.id ?? "" });
    await expect.poll(() => live.last("control")?.control.you).toBe(true);
    await pause(500);
    click(live, 100, 280);
    await expect.poll(() => live.last("downloads")?.downloads.map((d) => d.state)).toEqual(["completed"]);
    const secret = boss.tabs().find((t) => t.url === `${siteUrl}/${WORD}`)?.id ?? "";
    await command(secret, "Runtime.evaluate", { expression: "document.getElementById('get').click()", userGesture: true });
    await expect.poll(() => boss.last("downloads")?.downloads).toHaveLength(2);
    expect(live.last("downloads")?.downloads).toHaveLength(1);
    const fetched = (id: string, cookie: string) => fetch(`${serverUrl}/api/live/acct-a/downloads/${id}`, { headers: { cookie } });
    const [mine] = live.last("downloads")?.downloads ?? [];
    const other = boss.last("downloads")?.downloads.find((d) => d.id !== mine?.id);
    expect(await (await fetched(mine?.id ?? "", olive)).text()).toBe("a report");
    expect((await fetched(other?.id ?? "", olive)).status).toBe(404);
    expect((await fetched(mine?.id ?? "", otto)).status).toBe(404);

    await neverSaw(live);

    // Released: the view closes, and later messages do nothing.
    await asUser(olive, `/api/runs/${run}/release`, { claim: claimId });
    await expect.poll(() => live.closed(), { timeout: ENDS_WITHIN }).toBe(true);
    expect(live.last("closed")?.reason).toBe("you released the run");
    expect((await fetched(mine?.id ?? "", olive)).status).toBe(404);
    boss.close();
    await api.call("runs.stop", { params: { id: run } });
  });

  it("can't paste what someone else copied in another tab", async () => {
    const run = await waitingRun();
    const claimId = await claim(olive, run);
    await openTab(`${siteUrl}/${WORD}`);
    const boss = await openLive(admin);
    await expect.poll(() => titles(boss)).toContain(`${WORD} inbox`);
    const secret = idOf(boss, `${WORD} inbox`);
    const live = await openLive(olive);
    live.send({ type: "claims", claims: [claimId] });
    await expect.poll(() => titles(live)).toEqual(["Run page"]);
    const press = (from: Live, key: string, code: string, modifiers = 0) => {
      for (const event of ["down", "up"] as const) from.send({ type: "key", event, key, code, modifiers });
    };

    // The admin copies the other tab's text, which also leaves it selected (what a middle click pastes).
    boss.send({ type: "tab", action: "activate", id: secret });
    await expect.poll(() => boss.tabs().find((t) => t.active)?.id).toBe(secret);
    await pause(900);
    click(boss, 400, 60);
    press(boss, "a", "KeyA", 2);
    await pause(300);
    press(boss, "c", "KeyC", 2);
    await pause(500);
    live.send({ type: "tab", action: "activate", id: runTab(live)?.id ?? "" });
    await expect.poll(() => runTab(live)?.active).toBe(true);
    await expect.poll(() => live.last("control")?.control.you).toBe(true);
    await pause(900);

    /** What's in the run's input box, read the way a viewer can; then empties it. */
    const box = async () => {
      const before = live.messages.length;
      press(live, "a", "KeyA", 2);
      await pause(200);
      live.send({ type: "copy" });
      const read = () => live.messages.slice(before).find((m) => m.type === "selection");
      await expect.poll(read).toBeDefined();
      press(live, "Delete", "Delete");
      await pause(200);
      const found = read();
      return found && "text" in found ? found.text : null;
    };
    // The middle click first: reading the box selects its text, which a middle click would paste from then on.
    const ways: [string, () => void][] = [
      [
        "a middle click",
        () => {
          for (const event of ["down", "up"] as const)
            live.send({ type: "mouse", event, x: 100, y: 160, button: "middle", clicks: 1, modifiers: 0 });
        },
      ],
      ["Ctrl+V", () => press(live, "v", "KeyV", 2)],
      ["Ctrl+Shift+V", () => press(live, "V", "KeyV", 10)],
      ["Meta+V", () => press(live, "v", "KeyV", 4)],
      ["Shift+Insert", () => press(live, "Insert", "Insert", 8)],
      ["the Paste key", () => press(live, "Paste", "Paste")],
    ];
    for (const [name, go] of ways) {
      click(live, 100, 160);
      await pause(300);
      go();
      await pause(600);
      expect(await box(), name).toBe("");
    }
    // Their own text still arrives: the box can be read this way, so it was empty above.
    click(live, 100, 160);
    await pause(300);
    live.send({ type: "paste", text: "my own words" });
    await pause(500);
    expect(await box()).toBe("my own words");
    await neverSaw(live);
    boss.close();
    live.close();
  });

  it("refuses a claim that isn't theirs, isn't current or isn't of this profile, and a browser hold", async () => {
    const run = await waitingRun();
    const old = await claim(olive, run);
    await asUser(olive, `/api/runs/${run}/release`, { claim: old });
    const ottos = await claim(otto, run);
    const elsewhere = await waitingRun("acct-b");
    const olivesElsewhere = await claim(olive, elsewhere);
    await expect(openLive(olive, "acct-a", "?hold=h1")).rejects.toThrow();

    const views = await Promise.all(
      [[ottos], [old], [olivesElsewhere], []].map(async (claims) => {
        const live = await openLive(olive);
        live.send({ type: "claims", claims });
        live.send({ type: "tab", action: "new" });
        return live;
      }),
    );
    for (const live of views) {
      await expect.poll(() => live.closed(), { timeout: 30_000 }).toBe(true);
      expect(live.messages).toEqual([{ type: "closed", reason: "take control of a waiting run of this profile first" }]);
      expect(live.frames).toEqual([]);
    }
    await api.call("runs.stop", { params: { id: run } });
    await api.call("runs.stop", { params: { id: elsewhere } });
  });

  it.each([
    ["resumed", "the run went on", (run: string, c: string) => asUser(olive, `/api/runs/${run}/resume`, { claim: c })],
    ["parked", "the run was parked", (run: string, c: string) => asUser(olive, `/api/runs/${run}/park`, { claim: c })],
    [
      "taken over by someone else",
      "someone else took over",
      async (run: string, c: string) => {
        await asUser(olive, `/api/runs/${run}/release`, { claim: c });
        await claim(otto, run);
      },
    ],
    ["closed to a disabled user", "signed out", () => api.call("users.update", { params: { name: "olive" }, body: { disabled: true } })],
  ] as const)("ends at once when the run is %s", async (_, reason, change) => {
    const run = await waitingRun();
    const claimId = await claim(olive, run);
    const live = await openLive(olive);
    live.send({ type: "claims", claims: [claimId] });
    await expect.poll(() => live.last("tabs")).toBeDefined();
    await change(run, claimId);
    await expect.poll(() => live.closed(), { timeout: ENDS_WITHIN }).toBe(true);
    // A release followed at once by another's claim may be noticed in between.
    const given = live.last("closed")?.reason;
    if (given !== undefined) expect([reason, "you released the run"]).toContain(given);
    live.send({ type: "tab", action: "new" });
    await api.call("runs.stop", { params: { id: run } }).catch(() => {});
  });
});
