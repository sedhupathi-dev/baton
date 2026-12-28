import { ApiError } from "@baton/shared";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { eventBus } from "../events/bus.ts";
import { openStore, type Store } from "../store/db.ts";
import { createRepos, type Repos } from "../store/repos/index.ts";
import { fakeOs } from "../testing/fake-os.ts";
import { admit } from "./admission.ts";
import { type Display, linuxDisplay } from "./display.ts";
import { type BrowserManager, browserManager, MAX_MISSED_PINGS } from "./manager.ts";

let store: Store;
let repos: Repos;
let os: ReturnType<typeof fakeOs>;
let now: Date;
let pingOk: boolean;
let cleaned: string[];
let emptied: string[];
let forgottenPorts: number[];
let failDownloadSetup: boolean;
let manager: BrowserManager;
let opened = 0;

const advance = (minutes: number) => {
  now = new Date(now.getTime() + minutes * 60_000);
};

function makeManager(
  display: Display = { ensure: async () => ({ kind: "xvfb", display: 99 }) },
  extra: Partial<Parameters<typeof browserManager>[0]> = {},
) {
  const clock = { now: () => now };
  return browserManager({
    repos,
    processes: os.processes,
    launcher: os.launcher,
    display,
    profileFiles: {
      prepare: async () => {},
      cleanStale: async (dir) => void cleaned.push(dir),
      emptyDownloads: async (dir) => void emptied.push(dir),
    },
    ping: async () => pingOk,
    closeCleanly: async () => false,
    events: eventBus(repos, clock),
    audit: { record: async () => {} },
    clock,
    paths: { profileDir: (id) => `/home/b/profiles/${id}`, downloadDir: (id) => `/home/b/downloads/${id}` },
    claimDownloads: async () => {
      if (failDownloadSetup) throw new Error("downloads setup failed");
    },
    forgetDownloads: (port) => void forgottenPorts.push(port),
    machine: async () => ({
      cpus: 4,
      load1: 1.2,
      load5: 1,
      load15: 0.8,
      cpuPercent: 34,
      memoryTotalMb: 7319,
      memoryAvailableMb: 5000,
    }),
    newId: (() => {
      let n = 0;
      return () => `id${++n}`;
    })(),
    onOpened: () => opened++,
    ...extra,
  });
}

beforeEach(async () => {
  store = await openStore(":memory:");
  repos = createRepos(store.db);
  os = fakeOs("/home/b/profiles/");
  now = new Date("2026-11-22T10:00:00.000Z");
  pingOk = true;
  cleaned = [];
  emptied = [];
  forgottenPorts = [];
  failDownloadSetup = false;
  opened = 0;
  const at = now.toISOString();
  await repos.groups.create({ id: "g", name: "team", createdAt: at, settings: { idleCloseMin: 15 } });
  for (const name of ["acct-a", "acct-b", "acct-c"])
    await repos.profiles.create({ id: name, name, groupId: "g", createdAt: at, settings: {} });
  manager = makeManager();
});
afterEach(() => store.close());

const types = async () => (await repos.events.list()).map((e) => e.type);

describe("admit", () => {
  it("allows below the limit, people over it only when they agree, runs never", () => {
    expect(admit({ kind: "run" }, 1, 2)).toEqual({ ok: true, overLimit: false });
    expect(admit({ kind: "run" }, 2, 2)).toEqual({ ok: false, open: 2, max: 2 });
    expect(admit({ kind: "manual", overLimit: false }, 2, 2).ok).toBe(false);
    expect(admit({ kind: "manual", overLimit: true }, 2, 2)).toEqual({ ok: true, overLimit: true });
    expect(admit({ kind: "run" }, 3, 2).ok).toBe(false); // still over after one closes from 3 → stays blocked at 2
  });
});

describe("opening and closing", () => {
  it("opens a browser with the profile's settings and records it", async () => {
    const { browser, holderId } = await manager.open("acct-a");
    expect(browser).toMatchObject({ profile: "acct-a", state: "open", pid: 1000, display: 99, overLimit: false, idleSince: null });
    expect(browser.holders).toEqual([expect.objectContaining({ id: holderId, kind: "manual" })]);
    expect(os.launches[0]).toMatchObject({ profileDir: "/home/b/profiles/acct-a", windowSize: "1920,1080" });
    expect(emptied).toEqual(["/home/b/downloads/acct-a"]);
    expect(opened).toBe(1);
    expect(await types()).toEqual(["browser.opened"]);
  });

  it("joins an open browser instead of launching a second one", async () => {
    await manager.open("acct-a");
    const second = await manager.open("acct-a");
    expect(second.browser.holders).toHaveLength(2);
    expect(os.launches).toHaveLength(1);
    expect(emptied).toHaveLength(1); // a run's downloads aren't emptied by someone joining
  });

  it("refuses over the limit with the machine's load, and goes over when asked", async () => {
    await manager.open("acct-a");
    await manager.open("acct-b");
    const err = await manager.open("acct-c").catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ApiError);
    expect(err).toMatchObject({
      code: "over_limit",
      details: { open: 2, max: 2, browsers: ["acct-a", "acct-b"], machine: { cpuPercent: 34 } },
    });
    const over = await manager.open("acct-c", { overLimit: true });
    expect(over.browser.overLimit).toBe(true);
  });

  it("forgets a failed launch and says why", async () => {
    os.failNextLaunch("chrome crashed on start");
    await expect(manager.open("acct-a")).rejects.toThrow(/could not open the browser of acct-a: chrome crashed on start/);
    expect(await manager.list()).toEqual([]);
    expect(await types()).toEqual(["browser.launch_failed"]);
  });

  it("forgets download tracking if browser download setup fails", async () => {
    failDownloadSetup = true;
    await expect(manager.open("acct-a")).rejects.toThrow(/downloads setup failed/);
    expect(forgottenPorts).toEqual([10000]);
    expect(await manager.list()).toEqual([]);
  });

  it("closes: kills the process group, cleans the folder, forgets it", async () => {
    await manager.open("acct-a");
    await manager.close("acct-a");
    expect(os.killed).toEqual([1000]);
    expect(forgottenPorts).toEqual([10000]);
    expect(cleaned).toEqual(["/home/b/profiles/acct-a"]);
    expect(await manager.list()).toEqual([]);
    await expect(manager.close("acct-a")).rejects.toMatchObject({ code: "not_found" });
  });

  it("refuses to close a browser a run holds, unless forced", async () => {
    await manager.open("acct-a");
    const rec = await repos.browsers.get("acct-a");
    if (!rec) throw new Error("no record");
    await repos.browsers.put({ ...rec, holders: [{ id: "r1", kind: "run", since: rec.openedAt, lastActiveAt: rec.openedAt }] });
    await expect(manager.close("acct-a")).rejects.toMatchObject({ code: "conflict" });
    await manager.close("acct-a", { force: true });
    expect(await manager.list()).toEqual([]);
  });

  it("serialises operations on one profile", async () => {
    const [a, b] = await Promise.all([manager.open("acct-a"), manager.open("acct-a")]);
    expect(os.launches).toHaveLength(1);
    expect(b.browser.holders.map((h) => h.id)).toContain(a.holderId);
  });

  it("rejects an unknown profile", async () => {
    await expect(manager.open("nope")).rejects.toMatchObject({ code: "not_found" });
  });
});

describe("sweep", () => {
  it("closes a forgotten manual session after manualIdleMin", async () => {
    await manager.open("acct-a");
    advance(29);
    await manager.sweep();
    expect(await manager.list()).toHaveLength(1);
    advance(2);
    await manager.sweep();
    expect(await manager.list()).toEqual([]);
    expect((await repos.events.list()).at(-1)).toMatchObject({ type: "browser.closed", data: { reason: "nobody used it for 30 minutes" } });
  });

  it("keeps a manual session alive while it's touched", async () => {
    const { holderId } = await manager.open("acct-a");
    for (let i = 0; i < 4; i++) {
      advance(20);
      await manager.touch("acct-a", holderId);
      await manager.sweep();
    }
    expect(await manager.list()).toHaveLength(1);
  });

  it("closes a browser nobody holds after the group's idle time", async () => {
    await manager.open("acct-a");
    const rec = await repos.browsers.get("acct-a");
    if (!rec) throw new Error("no record");
    await repos.browsers.put({ ...rec, holders: [] }); // e.g. a run that released it
    await manager.sweep();
    expect((await manager.list())[0]?.idleSince).toBe(now.toISOString());
    advance(15);
    await manager.sweep();
    expect(await manager.list()).toEqual([]);
  });

  it("notices a browser whose process died", async () => {
    await manager.open("acct-a");
    const proc = os.procs.get(1000);
    if (proc) proc.alive = false;
    await manager.sweep();
    expect(await manager.list()).toEqual([]);
    expect((await repos.events.list()).at(-1)).toMatchObject({ type: "browser.gone", data: { reason: "the browser process exited" } });
  });

  it(`kills a browser that misses ${MAX_MISSED_PINGS} pings in a row`, async () => {
    await manager.open("acct-a");
    pingOk = false;
    for (let i = 0; i < MAX_MISSED_PINGS - 1; i++) await manager.sweep();
    expect(await manager.list()).toHaveLength(1);
    await manager.sweep();
    expect(await manager.list()).toEqual([]);
    expect(os.killed).toEqual([1000]);
  });

  it("kills baton Chromes that have no record", async () => {
    os.procs.set(4242, { dir: "/home/b/profiles/acct-c", port: 1, alive: true });
    await manager.sweep();
    expect(os.killed).toEqual([4242]);
    expect(await types()).toEqual(["browser.orphan_killed"]);
  });

  it("renews the watchdog lease", async () => {
    await manager.open("acct-a");
    advance(5);
    await manager.sweep();
    expect((await repos.browsers.get("acct-a"))?.leaseUntil).toBe("2026-11-22T10:15:00.000Z");
  });
});

describe("a change of the proxy while an old browser closes", () => {
  const PROXY = "http://proxy.example.com:8080";
  const settled = () => new Promise((r) => setTimeout(r, 20));
  /** A manager whose browsers take until `finishClosing` to close. */
  function slow() {
    let finishClosing = () => {};
    const closing = new Promise<void>((resolve) => {
      finishClosing = resolve;
    });
    const m = makeManager(undefined, {
      closeCleanly: async (port) => {
        await closing;
        for (const p of os.procs.values()) if (p.port === port) p.alive = false;
        return true;
      },
    });
    return { m, finishClosing };
  }
  const launchedWith = () => os.launches.at(-1)?.extraArgs ?? [];
  const changes = {
    "a saved proxy": () => repos.profiles.update("acct-a", { settings: { proxy: PROXY } }),
    "a move into a proxied group": async () => {
      await repos.groups.create({ id: "p", name: "proxied", createdAt: now.toISOString(), settings: { proxy: PROXY } });
      await repos.profiles.update("acct-a", { groupId: "p" });
    },
  };
  const ways = {
    open: (m: BrowserManager) => m.open("acct-a"),
    holdForRun: (m: BrowserManager) => m.holdForRun("acct-a", "r1"),
  };

  describe.each(Object.keys(changes) as (keyof typeof changes)[])("%s", (change) => {
    it.each(Object.keys(ways) as (keyof typeof ways)[])("counts for %s waiting for the lock", async (way) => {
      const { m, finishClosing } = slow();
      await m.open("acct-a");
      const closed = m.close("acct-a");
      await settled();
      const next = ways[way](m);
      await settled();
      await changes[change]();
      finishClosing();
      await Promise.all([closed, next]);
      expect(launchedWith()).toContain(`--proxy-server=${PROXY}`);
    });
  });

  it("counts when it comes while an outdated browser is being replaced", async () => {
    const { m, finishClosing } = slow();
    await m.open("acct-a");
    const [record] = await repos.browsers.list();
    if (record) await repos.browsers.put({ ...record, holders: [], idleSince: now.toISOString() });
    await repos.profiles.update("acct-a", { settings: { proxy: "http://first.example.com:1" } });
    const next = m.open("acct-a");
    await settled();
    await repos.profiles.update("acct-a", { settings: { proxy: PROXY } });
    finishClosing();
    await next;
    expect(launchedWith()).toContain(`--proxy-server=${PROXY}`);
  });
});

describe("a proxy the browser command adds by itself", () => {
  const PROXY = "http://proxy.example.com:8080";
  /** Leaves the profile's browser open with nobody holding it. */
  async function idle(m: BrowserManager) {
    const { pid } = (await m.open("acct-a")).browser;
    const [record] = await repos.browsers.list();
    if (record) await repos.browsers.put({ ...record, holders: [], idleSince: now.toISOString() });
    return pid;
  }
  const wrap = (pid: number | null) => {
    const p = os.procs.get(pid as number);
    if (p) p.args = ["--proxy-server=http://own.example.com:3128"];
  };

  it("is left to it: an idle browser of a profile without a proxy is used again", async () => {
    const pid = await idle(manager);
    wrap(pid);
    expect((await manager.open("acct-a")).browser.pid).toBe(pid);
    expect(os.launches).toHaveLength(1);
  });

  it("isn't mistaken for one Baton gave, which is dropped once removed, also after a restart", async () => {
    await repos.profiles.update("acct-a", { settings: { proxy: PROXY } });
    const pid = await idle(manager);
    await repos.profiles.update("acct-a", { settings: {} });
    const restarted = makeManager();
    await restarted.recover();
    expect((await restarted.open("acct-a")).browser.pid).not.toBe(pid);
    expect(os.launches.at(-1)?.extraArgs).toBeUndefined();
  });
});

describe("a browser command that sets a proxy after Baton's", () => {
  it.each([
    ["server", "--proxy-server=http://own.example.com:3128"],
    ["bypass list", "--proxy-bypass-list=*.example.net"],
  ])("gets no password and no browser (%s)", async (_what, added) => {
    const signInToProxy = vi.fn(async () => {});
    const wrapped = makeManager(undefined, {
      launcher: {
        launch: async (request) => os.launcher.launch({ ...request, extraArgs: [...(request.extraArgs ?? []), added] }),
      },
      proxySecret: async () => "acct-a:password",
      proxySecretIdentity: async () => ({ scope: "global", scopeName: null, updatedAt: "2026-11-01T00:00:00.000Z" }),
      signInToProxy,
    });
    await repos.groups.setSettings("g", { proxy: "http://proxy.example.com:8080", proxySecret: "proxy-login" });
    await expect(wrapped.open("acct-a")).rejects.toThrow("the browser command sets its own proxy");
    expect(signInToProxy).not.toHaveBeenCalled();
    expect(os.killed).toHaveLength(1);
    expect(await repos.browsers.list()).toEqual([]);
  });
});

describe("recover", () => {
  it("reattaches browsers that survived a server restart", async () => {
    await manager.open("acct-a");
    const restarted = makeManager();
    await restarted.recover();
    expect(await restarted.list()).toHaveLength(1);
    expect(await types()).toEqual(["browser.opened", "browser.reattached"]);
  });

  it("signs in to the proxy again after a restart, unless the browser is in use", async () => {
    const proxied = () =>
      makeManager(undefined, {
        proxySecret: async () => "acct-a:password",
        proxySecretIdentity: async () => ({ scope: "global", scopeName: null, updatedAt: "2026-11-01T00:00:00.000Z" }),
        signInToProxy: async () => {},
      });
    await repos.groups.setSettings("g", { proxy: "http://proxy.example.com:8080", proxySecret: "proxy-login" });
    const before = proxied();
    const held = (await before.open("acct-a")).browser.pid;
    const idle = (await before.open("acct-b")).browser.pid;
    const record = await repos.browsers.get("acct-b");
    if (record) await repos.browsers.put({ ...record, holders: [], idleSince: now.toISOString() });
    const restarted = proxied();
    await restarted.recover();
    expect((await restarted.open("acct-a")).browser.pid).toBe(held);
    const reopened = (await restarted.open("acct-b")).browser.pid;
    expect(reopened).not.toBe(idle);
    // Now it's known again.
    const again = await repos.browsers.get("acct-b");
    if (again) await repos.browsers.put({ ...again, holders: [], idleSince: now.toISOString() });
    expect((await restarted.open("acct-b")).browser.pid).toBe(reopened);
  });

  it("forgets browsers a power cut took, and cleans their folders", async () => {
    await manager.open("acct-a");
    os.procs.clear(); // everything is gone after the cut
    const restarted = makeManager();
    await restarted.recover();
    expect(await restarted.list()).toEqual([]);
    expect(cleaned).toContain("/home/b/profiles/acct-a");
    expect((await repos.events.list()).at(-1)).toMatchObject({ type: "browser.gone" });
  });

  it("doesn't trust a reused pid", async () => {
    await manager.open("acct-a");
    os.procs.set(1000, { dir: "/somewhere/else", port: 1, alive: true }); // same pid, different process
    const restarted = makeManager();
    await restarted.recover();
    expect(await restarted.list()).toEqual([]);
    expect(os.killed).toEqual([]); // and it isn't ours to kill
  });
});

describe("display modes", () => {
  it("reads displayMode on open, keeps browsers.display null for window/headless, and reuses Xvfb across modes", async () => {
    let xvfbStarts = 0;
    const aliveSockets = new Set<string>();
    const makeDisplay = () =>
      linuxDisplay({
        start: async () => {
          xvfbStarts++;
          const d = 90 + xvfbStarts;
          aliveSockets.add(`/tmp/.X11-unix/X${d}`);
          return { display: d, pid: 500 + xvfbStarts, stop: () => {} };
        },
        exists: (p) => aliveSockets.has(p),
        env: () => ({ DISPLAY: ":0" }),
      });

    await repos.settings.setGlobal({ maxBrowsers: 4 }); // old db without displayMode → auto (xvfb)
    const m1 = makeManager(makeDisplay());
    const a = await m1.open("acct-a");
    expect(a.browser.display).toBe(91);
    expect(os.launches[0]?.screen).toEqual({ kind: "xvfb", display: 91 });
    expect(xvfbStarts).toBe(1);

    await repos.settings.setGlobal({ maxBrowsers: 4, displayMode: "headless" });
    const b = await m1.open("acct-b");
    expect(b.browser.display).toBeNull();
    expect(os.launches[1]?.screen).toEqual({ kind: "headless" });
    expect(xvfbStarts).toBe(1);

    await repos.settings.setGlobal({ maxBrowsers: 4, displayMode: "window" });
    const c = await m1.open("acct-c");
    expect(c.browser.display).toBeNull();
    expect(os.launches[2]?.screen).toEqual({ kind: "window" });
    expect(xvfbStarts).toBe(1);

    // Server restarts with a fresh display instance: recovers all three modes and reuses :91 for a new xvfb browser.
    const m2 = makeManager(makeDisplay());
    await m2.recover();
    const recovered = await m2.list();
    expect(recovered.map((x) => [x.profile, x.display])).toEqual([
      ["acct-a", 91],
      ["acct-b", null],
      ["acct-c", null],
    ]);

    await repos.profiles.create({ id: "acct-d", name: "acct-d", groupId: "g", createdAt: now.toISOString(), settings: {} });
    await repos.settings.setGlobal({ maxBrowsers: 4, displayMode: "xvfb" });
    const d = await m2.open("acct-d");
    expect(d.browser.display).toBe(91);
    expect(xvfbStarts).toBe(1);
  });
});

describe("closeAll", () => {
  it("closes every open browser cleanly (including run-held ones) and cleans stale locks", async () => {
    const cleanlyClosedPorts: number[] = [];
    const clock = { now: () => now };
    const m = browserManager({
      repos,
      processes: os.processes,
      launcher: os.launcher,
      display: { ensure: async () => ({ kind: "xvfb", display: 99 }) },
      profileFiles: {
        prepare: async () => {},
        cleanStale: async (dir) => void cleaned.push(dir),
        emptyDownloads: async (dir) => void emptied.push(dir),
      },
      ping: async () => true,
      closeCleanly: async (port) => {
        cleanlyClosedPorts.push(port);
        for (const proc of os.procs.values()) {
          if (proc.port === port) proc.alive = false;
        }
        return true;
      },
      events: eventBus(repos, clock),
      audit: { record: async () => {} },
      clock,
      paths: { profileDir: (id) => `/home/b/profiles/${id}`, downloadDir: (id) => `/home/b/downloads/${id}` },
      machine: async () => null,
      newId: (() => {
        let n = 0;
        return () => `id${++n}`;
      })(),
    });

    await m.open("acct-a");
    await m.holdForRun("acct-b", "run-1");
    expect(await m.list()).toHaveLength(2);

    await m.closeAll("server stopping");
    expect(await m.list()).toEqual([]);
    expect(cleanlyClosedPorts).toHaveLength(2);
    expect(os.killed).toEqual([]); // exited cleanly via CDP, no signal needed
    expect(cleaned).toEqual(expect.arrayContaining(["/home/b/profiles/acct-a", "/home/b/profiles/acct-b"]));
    await expect(m.open("acct-a")).rejects.toMatchObject({ code: "conflict", message: expect.stringMatching(/stopping/) });
    await expect(m.holdForRun("acct-b", "run-2")).rejects.toMatchObject({ code: "conflict", message: expect.stringMatching(/stopping/) });
  });
});
