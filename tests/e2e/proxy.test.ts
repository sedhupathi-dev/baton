/**
 * A profile's proxy with a real server and a real Chrome: everything the browser sends goes through it, and when it
 * can't be used the browser doesn't open. See docs/settings.md ("A proxy for a profile").
 */
import { mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import { get, type RequestOptions } from "node:http";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import {
  browserWsUrl,
  connectCdp,
  findChrome,
  freePort,
  launchChrome,
  onlineThroughBrowser,
  proxyPlan,
  type RunningServer,
  runInit,
  startServer,
} from "@baton/server";
import type { Client, RunDetail } from "@baton/shared";
import { localClient } from "@baton/shared/socket";
import { type Browser, type BrowserContext, chromium, type Page } from "playwright-core";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { missingPrerequisite, stopWatchdog, testDisplay } from "./helpers.ts";
import { lanAddress, PROXY_LOGIN, PROXY_PASSWORD, PROXY_USER, type ProxyLab, startProxyLab } from "./proxy-lab.ts";

// Setting a proxy needs a team licence: the server under test trusts a key pair made here.
const keys = await vi.hoisted(async () => (await import("@baton/server/testing")).testLicenceKeys());
vi.mock("../../packages/server/src/licence/public-keys.ts", () => ({ LICENCE_PUBLIC_KEYS: keys.publicKeys }));
vi.setConfig({ testTimeout: 120_000, expect: { poll: { timeout: 30_000 } } });

const missing = missingPrerequisite();

describe.skipIf(missing !== null)(`a profile's proxy${missing ? ` (skipped: ${missing})` : ""}`, () => {
  let home: string;
  let lab: ProxyLab;
  let server: RunningServer;
  let api: Client;
  let screen: Awaited<ReturnType<typeof testDisplay>>;
  const printed: string[] = [];
  const answers: unknown[] = [];

  const licence = () => keys.licence({ expiresAt: new Date(Date.now() + 86_400_000).toISOString() });
  const proxied = () => ({ proxy: lab.url, proxySecret: "proxy-login" });

  async function start() {
    server = await startServer({
      home,
      host: "127.0.0.1",
      port: 0,
      sweepIntervalMs: 60 * 60 * 1000,
      display: screen.display,
      log: (line) => printed.push(line),
    });
    api = localClient(join(home, "baton.sock"));
  }

  beforeAll(async () => {
    home = await mkdtemp(join(tmpdir(), "baton-proxy-e2e-"));
    screen = await testDisplay();
    lab = await startProxyLab();
    await runInit({ home, host: "127.0.0.1", port: 4700, password: "a long password" });
    await start();
    await api.call("licence.set", { body: { key: licence() } });
    await api.call("groups.create", { body: { name: "team" } });
    await api.call("secrets.set", { body: { name: "proxy-login", value: PROXY_LOGIN, sites: [] } });
    await api.call("profiles.create", { body: { name: "acct-a", group: "team", settings: proxied() } });
  }, 120_000);

  // No test inherits another's, also not from one that failed half way: a browser that was refused once has dropped
  // the proxy's password, and would be refused from then on.
  afterEach(async () => {
    for (const run of (await api.call("runs.list", { query: { active: true } })).runs) {
      await api.call("runs.stop", { params: { id: run.id } }).catch(() => {});
    }
    for (const b of await api.call("browsers.list")) {
      await api.call("browser.close", { params: { name: b.profile }, query: { force: true } });
    }
    await api.call("licence.set", { body: { key: licence() } });
    await api.call("secrets.set", { body: { name: "proxy-login", value: PROXY_LOGIN, sites: [] } });
    await api.call("profiles.patch", { params: { name: "acct-a" }, body: { set: proxied() } });
    await lab.reset();
  }, 60_000);

  afterAll(async () => {
    for (const b of (await api?.call("browsers.list").catch(() => [])) ?? []) {
      await api.call("browser.close", { params: { name: b.profile }, query: { force: true } }).catch(() => {});
    }
    await server?.stop();
    await stopWatchdog(home);
    screen?.stop();
    await lab?.stop();
    await rm(home, { recursive: true, force: true });
  }, 120_000);

  const close = () => api.call("browser.close", { params: { name: "acct-a" }, query: { force: true } }).catch(() => {});
  async function open() {
    const opened = await api.call("browser.open", { params: { name: "acct-a" }, body: { overLimit: true } });
    answers.push(opened);
    return opened.browser;
  }
  /** Runs `fn` with a script's own connection to the profile's open browser. */
  async function withScript<T>(fn: (page: Page, context: BrowserContext, browser: Browser) => Promise<T>): Promise<T> {
    const [b] = await api.call("browsers.list");
    const browser = await chromium.connectOverCDP(`http://127.0.0.1:${b?.port}`);
    try {
      const context = browser.contexts()[0] as BrowserContext;
      const page = await context.newPage();
      return await fn(page, context, browser);
    } finally {
      await browser.close().catch(() => {});
    }
  }
  /** Refusals of what a page or script asked for, and of the sign-in; Chrome's own requests aren't counted. */
  const ours = () => lab.log.refused.filter((r) => /\.(test|invalid)\b|localhost/.test(r));
  const through = (what: string) => expect.poll(() => lab.log.proxy.join("\n")).toContain(what);

  it("has a lab that records a direct request from a port the proxy used before", async () => {
    const asked = (options: RequestOptions) =>
      new Promise<number>((done, failed) => {
        get(options, (answer) => answer.resume().on("end", () => done(answer.statusCode ?? 0))).on("error", failed);
      });
    const authorization = `Basic ${Buffer.from(PROXY_LOGIN).toString("base64")}`;
    const headers = { "proxy-authorization": authorization, connection: "close" };
    expect(await asked({ host: "127.0.0.1", port: lab.proxyPort, path: lab.at("first.test"), headers, agent: false })).toBe(200);
    const port = lab.state.lastPort;
    await lab.reset();
    // From another loopback address, so that the port can be taken again at once.
    const from = { localAddress: "127.0.0.2", localPort: port };
    expect(await asked({ host: "127.0.0.1", port: lab.sitePort, path: "/again", agent: false, ...from })).toBe(200);
    await expect.poll(() => lab.log.direct).toContain("127.0.0.1/again");
  });

  it("says which proxy it uses, without the password", async () => {
    expect((await open()).proxy).toBe(lab.url);
    await close();
  });

  // Each of these is the first thing its browser sends after opening, so it can't lean on an earlier page.
  const opener = () => lab.at("localhost", "/opener");
  const firsts: [string, (page: Page) => Promise<unknown>, () => string][] = [
    ["a page", (p) => p.goto(lab.at("app.test")), () => "app.test"],
    ["a popup", async (p) => p.evaluate((u) => void window.open(u), lab.at("popup.test")), () => "popup.test"],
    [
      "a frame from another site",
      (p) =>
        p.evaluate((u) => {
          document.body.append(Object.assign(document.createElement("iframe"), { src: u }));
        }, lab.at("frame.test")),
      () => "frame.test",
    ],
    [
      "a dedicated worker",
      (p) => p.evaluate((u) => new Promise((r) => (new Worker(`/worker.js?url=${u}`).onmessage = r)), lab.at("worker.test", "/w")),
      () => "worker.test",
    ],
    [
      "a shared worker",
      (p) =>
        p.evaluate((u) => new Promise((r) => (new SharedWorker(`/shared.js?url=${u}`).port.onmessage = r)), lab.at("shared.test", "/s")),
      () => "shared.test",
    ],
    [
      "a service worker",
      (p) =>
        p.evaluate(
          async (u) => {
            await navigator.serviceWorker.register(`/sw.js?url=${u}`);
            const { active } = await navigator.serviceWorker.ready;
            await new Promise((r) => {
              navigator.serviceWorker.onmessage = r;
              active?.postMessage(1);
            });
          },
          lab.at("service.test", "/sw"),
        ),
      () => "service.test",
    ],
    [
      "a WebSocket",
      (p) =>
        p.evaluate(
          (u) =>
            new Promise<void>((ok, fail) => {
              const socket = new WebSocket(u);
              socket.onopen = () => ok();
              socket.onerror = () => fail(new Error("the socket didn't open"));
            }),
          lab.at("socket.test").replace("http:", "ws:"),
        ),
      () => "CONNECT socket.test",
    ],
    [
      "a secure WebSocket",
      // The test site has no certificate: what matters is that the proxy lets the tunnel through.
      (p) => p.evaluate((u) => void new WebSocket(u), lab.at("secure-socket.test").replace("http:", "wss:")),
      () => "CONNECT secure-socket.test",
    ],
    [
      "a download",
      async (p) => {
        const [download] = await Promise.all([
          p.waitForEvent("download"),
          p.evaluate(
            (u) => {
              const link = Object.assign(document.createElement("a"), { href: u, download: "report" });
              document.body.append(link);
              link.click();
            },
            lab.at("files.test", "/file"),
          ),
        ]);
        expect(await download.failure()).toBeNull();
      },
      () => "files.test",
    ],
  ];

  it.each(firsts)("sends %s through the proxy, with the password, as the first thing", async (_what, act, seen) => {
    lab.log.proxy.length = 0;
    lab.log.refused.length = 0;
    await close();
    await open();
    // The one refusal is Chrome learning that the proxy asks for a password, before anything of the script's.
    expect(ours()).toHaveLength(1);
    await withScript(async (page) => {
      await page.goto(opener());
      await act(page);
      await through(seen());
    });
    expect(ours()).toHaveLength(1);
    expect(lab.log.direct.filter((d) => !d.startsWith("localhost"))).toEqual([]);
    await close();
  });

  it("leaves a site's own sign-in to the script, and keeps the script's routes working", async () => {
    await open();
    await withScript(async (page, context) => {
      await context.setHTTPCredentials({ username: "site-user", password: "site-password" });
      let routed = 0;
      await page.route("**/*", (route) => {
        routed++;
        return route.continue();
      });
      const answer = await page.goto(lab.at("private.test", "/private"));
      expect(await answer?.text()).toBe("signed in");
      expect(routed).toBeGreaterThan(0);
    });
    expect(lab.log.authorization).toContain("site-user:site-password");
    expect(lab.log.authorization.join()).not.toContain(PROXY_PASSWORD);
    await close();
  });

  it("never lets a browser context of the script's own go out directly", async () => {
    await open();
    await withScript(async (_page, _context, browser) => {
      const own = await (await browser.newContext()).newPage();
      // It has no password of its own, so the proxy refuses it.
      await expect(own.goto(lab.at("own.test"), { timeout: 60_000 })).rejects.toThrow(/ERR_INVALID_AUTH_CREDENTIALS|ERR_PROXY/);
    });
    expect(lab.log.direct).not.toContain("own.test/");
    await close();
  });

  it("reaches localhost directly and this machine's network address through the proxy", async () => {
    await open();
    lab.log.direct.length = 0;
    lab.log.proxy.length = 0;
    const asked = () => `the proxy was asked for: ${lab.log.proxy.join(", ") || "nothing"}`;
    await withScript(async (page) => {
      // `goto` takes any answer, the lab's own 502 too.
      const status = async (url: string) => (await page.goto(url))?.status();
      expect(await status(lab.at("127.0.0.1", "/loopback")), asked()).toBe(200);
      const lan = lanAddress();
      if (lan) expect(await status(lab.at(lan, "/network")), asked()).toBe(200);
      if (lan) await through(`${lan}:${lab.sitePort}/network`);
    });
    await expect.poll(() => lab.log.direct, { message: asked() }).toContain("127.0.0.1/loopback");
    expect(lab.log.direct.filter((d) => !/^(127\.0\.0\.1|localhost)\//.test(d))).toEqual([]);
    await close();
  });

  /** Everything a page can do to get a UDP packet out to this machine's address. */
  async function tryUdp(page: Page, lan: string) {
    await page.goto(opener());
    await page.evaluate(
      async (urls) => {
        for (const url of urls) {
          const peer = new RTCPeerConnection({ iceServers: [{ urls: url, username: "a", credential: "b" }] });
          peer.createDataChannel("x");
          await peer.setLocalDescription(await peer.createOffer());
        }
        await new Promise((r) => setTimeout(r, 5000));
      },
      [`stun:${lan}:${lab.udpPort}`, `turn:${lan}:${lab.udpPort}?transport=udp`, `turn:${lan}:${lab.turnPort}?transport=tcp`],
    );
    // WebTransport is QUIC, over UDP.
    await page.evaluate(
      (url) => Promise.race([new WebTransport(url).ready.catch(() => {}), new Promise((r) => setTimeout(r, 3000))]),
      `https://${lan}:${lab.udpPort}/`,
    );
  }

  /** Chrome of its own with the arguments the server uses for `proxy`, less those `drop` names. */
  async function withOwnChrome<T>(proxy: string, drop: RegExp | null, extra: string[], fn: (page: Page, browser: Browser) => Promise<T>) {
    const dir = await mkdtemp(join(tmpdir(), "baton-proxy-chrome-"));
    const chrome = await launchChrome({
      executable: findChrome({ configured: process.env.BATON_CHROME }),
      userDataDir: join(dir, "profile"),
      screen: await screen.display.ensure(),
      extraArgs: [...proxyPlan(proxy, []).args.filter((a) => !drop?.test(a)), ...extra],
    });
    try {
      const browser = await chromium.connectOverCDP(`http://127.0.0.1:${chrome.port}`);
      const page = await browser.contexts()[0]?.newPage();
      if (!page) throw new Error("no page");
      return await fn(page, browser);
    } finally {
      chrome.stop();
      await rm(dir, { recursive: true, force: true, maxRetries: 5 });
    }
  }

  // The control for the test below: without these flags the same page does send UDP, so no UDP there means something.
  it("would send UDP for WebRTC without the flags", async () => {
    lab.log.udp = 0;
    await withOwnChrome(lab.url, /webrtc/, [], (page) => tryUdp(page, lanAddress() ?? "127.0.0.1"));
    expect(lab.log.udp).toBeGreaterThan(0);
  });

  it("sends no UDP for WebRTC, and reaches a TURN server only through the proxy", async () => {
    await open();
    const lan = lanAddress() ?? "127.0.0.1";
    lab.log.udp = 0;
    lab.log.proxy.length = 0;
    lab.log.direct.length = 0;
    await withScript((page) => tryUdp(page, lan));
    expect(lab.log.udp).toBe(0);
    if (lanAddress()) {
      await through(`CONNECT ${lan}:${lab.turnPort}`);
      expect(lab.log.direct).not.toContain("turn");
    }
    await close();
  });

  it("looks up no name on this machine, whatever a page asks for", async () => {
    // Chrome's own record of what it resolved, with the arguments the server uses.
    const dir = await mkdtemp(join(tmpdir(), "baton-proxy-dns-"));
    const netLog = join(dir, "net.json");
    const xvfb = await screen.display.ensure();
    const chrome = await launchChrome({
      executable: findChrome({ configured: process.env.BATON_CHROME }),
      userDataDir: join(dir, "profile"),
      screen: xvfb,
      extraArgs: [...proxyPlan(`socks5://127.0.0.1:${await freePort()}`, []).args, `--log-net-log=${netLog}`],
    });
    try {
      const browser = await chromium.connectOverCDP(`http://127.0.0.1:${chrome.port}`);
      const page = await browser.contexts()[0]?.newPage();
      if (!page) throw new Error("no page");
      await page.goto(lab.at("localhost", "/opener"));
      await page.evaluate(async () => {
        for (const rel of ["dns-prefetch", "preconnect"]) {
          document.head.append(Object.assign(document.createElement("link"), { rel, href: `http://${rel}.test/` }));
        }
        for (const urls of ["stun:stun-name.test:3478", "turn:turn-name.test:3478?transport=tcp"]) {
          const peer = new RTCPeerConnection({ iceServers: [{ urls, username: "a", credential: "b" }] });
          peer.createDataChannel("x");
          await peer.setLocalDescription(await peer.createOffer());
        }
        await fetch("http://fetched-name.test/").catch(() => {});
        await new Promise((r) => setTimeout(r, 5000));
      });
      const cdp = await browser.newBrowserCDPSession();
      await cdp.send("Browser.close").catch(() => {});
      // The log is complete once Chrome has closed itself. A half-written one can end in `}` too: it must parse.
      type NetLog = {
        constants: { logEventTypes: Record<string, number> };
        events: { type: number; params?: unknown }[];
      };
      const complete = async (): Promise<NetLog | null> => {
        try {
          return JSON.parse(await readFile(netLog, "utf8"));
        } catch {
          return null;
        }
      };
      let parsed: NetLog | null = null;
      await expect
        .poll(async () => {
          parsed = await complete();
          return parsed !== null;
        })
        .toBe(true);
      if (!parsed) throw new Error("no network log");
      const { constants, events } = parsed as NetLog;
      const asking = new Set(
        Object.entries(constants.logEventTypes)
          .filter(([name]) => /DNS_TRANSACTION|SYSTEM_TASK|DNS_TASK/.test(name))
          .map(([, type]) => type),
      );
      const lookedUp = events.filter((e) => asking.has(e.type) && /\.test\b/.test(JSON.stringify(e.params ?? {})));
      expect(lookedUp).toEqual([]);
    } finally {
      chrome.stop();
      await rm(dir, { recursive: true, force: true, maxRetries: 5 });
    }
  });

  it("goes through the proxy in a run, and refuses the script's own requests, which wouldn't", async () => {
    await api.call("automations.add", { body: { path: resolve("tests/e2e/automations/proxy-visit.ts") } });
    lab.log.direct.length = 0;
    const input = { url: lab.at("run.test"), direct: lab.at("127.0.0.1", "/from-the-script") };
    const run = await api.call("runs.start", { body: { automation: "proxy-visit", profile: "acct-a", input } });
    const done = await ended(run.id);
    expect(done.status).toBe("done");
    expect(done.result).toMatchObject({
      page: "at run.test/",
      request: expect.stringContaining("this profile has a proxy"),
      fetch: expect.stringContaining("this profile has a proxy"),
    });
    await through("run.test");
    expect(lab.log.direct).not.toContain("127.0.0.1/from-the-script");
    answers.push(done, await api.call("runs.log", { params: { id: run.id } }));
    await close();
  });

  it("refuses a page command's own requests, which wouldn't go through the proxy", async () => {
    lab.log.direct.length = 0;
    const body = { profile: "acct-a", url: lab.at("command.test") };
    const run = await api.call("runs.manual", { body });
    await expect
      .poll(async () => (await api.call("runs.get", { params: { id: run.id } })).status, { timeout: 90_000 })
      .toBe("needs_takeover");
    const { claimId } = await api.call("runs.claim", { params: { id: run.id }, body: { as: "test" } });
    const code = `const said = (e) => e.message;
      return [
        await page.request.get(${JSON.stringify(lab.at("127.0.0.1", "/from-a-command"))}).then((r) => r.status(), said),
        await context.request.fetch(${JSON.stringify(lab.at("127.0.0.1", "/from-a-command"))}).then((r) => r.status(), said),
      ];`;
    const out = await api.call("runs.page", { params: { id: run.id }, body: { claim: claimId, command: { kind: "eval", code } } });
    const refused = expect.stringContaining("this profile has a proxy");
    expect(out.value).toEqual([refused, refused]);
    expect(lab.log.direct).not.toContain("127.0.0.1/from-a-command");
    await api.call("runs.stop", { params: { id: run.id } });
    await close();
  });

  it("checks the connection through the browser, without touching its pages or cookies", async () => {
    await open();
    await withScript(async (page, context) => {
      await page.goto(lab.at("check.test", "/cookie"));
      let appeared = 0;
      context.on("page", () => appeared++);
      const pages = context.pages().length;
      const [b] = await api.call("browsers.list");
      const connect = async () => connectCdp(await browserWsUrl(b?.port as number));
      const check = (url: string) => onlineThroughBrowser([url], connect);
      const watcher = await connect();
      const tabs = async () => (await watcher.send("Target.getTargets", undefined)).targetInfos.filter((t) => t.url === "about:blank");
      const before = (await tabs()).length;
      lab.log.proxy.length = 0;
      lab.log.direct.length = 0;
      lab.log.cookies.length = 0;

      expect(await check(lab.at("check.test"))).toBe(true);
      expect(lab.log.proxy).toContain(`HEAD ${lab.at("check.test")}`);
      expect(await check(lab.at("check.test", "/status?code=404"))).toBe(true);
      expect(await check(lab.at("check.test", "/private"))).toBe(true);
      expect(await check(lab.at("check.test", "/status?code=503"))).toBe(false);
      // The proxy answers 502 for a site it can't reach, and refuses a tunnel to one.
      expect(await check("http://unreachable.invalid/")).toBe(false);
      expect(await check("https://unreachable.invalid/")).toBe(false);
      // Chrome upgrades all of `.app` by itself, with a redirect nobody sent: the https address is what's checked, and
      // the proxy can't reach it.
      expect(await check("http://unreachable.app/")).toBe(false);
      expect(lab.log.proxy).toContain("CONNECT unreachable.app:443");
      // A redirect is an answer, and isn't followed.
      expect(await check(lab.at("check.test", `/redirect?url=${encodeURIComponent(lab.at("followed.test"))}`))).toBe(true);
      expect(lab.log.proxy).not.toContain(`HEAD ${lab.at("followed.test")}`);
      expect(await onlineThroughBrowser([lab.at("check.test"), "http://unreachable.invalid/"], connect)).toBe(false);
      lab.state.refuse = true;
      try {
        expect(await check(lab.at("check.test"))).toBe(false);
      } finally {
        lab.state.refuse = false;
      }

      expect(lab.log.direct).toEqual([]);
      expect(lab.log.cookies).toEqual([]);
      expect([appeared, context.pages().length]).toEqual([0, pages]);
      await expect.poll(async () => (await tabs()).length).toBe(before);
      watcher.close();
    });
    await close();
  });

  it.skipIf(lanAddress() === null)("never asks the site directly when a step times out", async () => {
    await api.call("automations.add", { body: { path: resolve("tests/e2e/automations/proxy-stuck.ts") } });
    // An address this machine could reach by itself, so a check that went past the proxy would arrive.
    const url = lab.at(lanAddress() as string, "/stuck");
    lab.log.direct.length = 0;
    lab.log.proxy.length = 0;
    const run = await api.call("runs.start", { body: { automation: "proxy-stuck", profile: "acct-a", input: { url } } });
    await expect
      .poll(async () => (await api.call("runs.get", { params: { id: run.id } })).status, { timeout: 90_000 })
      .not.toMatch(/^(queued|running)$/);
    expect(lab.log.proxy).toContain(`HEAD ${new URL(url).origin}/`);
    expect(lab.log.direct).toEqual([]);
    await api.call("runs.stop", { params: { id: run.id } }).catch(() => {});
    await close();
  });

  async function ended(id: string): Promise<RunDetail> {
    await expect
      .poll(async () => (await api.call("runs.get", { params: { id } })).status, { timeout: 90_000 })
      .not.toMatch(/^(queued|running)$/);
    return api.call("runs.get", { params: { id } });
  }

  it("doesn't open with a wrong password, and says so in the run's log", async () => {
    await close();
    await api.call("secrets.set", { body: { name: "proxy-login", value: `${PROXY_USER}:wrong-password-77` } });
    await expect(open()).rejects.toThrow(/the proxy refused the name and password/);
    expect(await api.call("browsers.list")).toEqual([]);
    const input = { url: lab.at("run.test"), direct: lab.at("run.test") };
    const run = await api.call("runs.start", { body: { automation: "proxy-visit", profile: "acct-a", input } });
    expect((await ended(run.id)).status).toBe("failed");
    const log = await api.call("runs.log", { params: { id: run.id } });
    expect(log.lines.map((l) => l.message).join("\n")).toContain("the proxy refused the name and password");
    expect(await api.call("browsers.list")).toEqual([]);
    answers.push(log);
    await api.call("secrets.set", { body: { name: "proxy-login", value: PROXY_LOGIN } });
  });

  it("doesn't open when the secret is gone", async () => {
    await api.call("secrets.delete", { params: { name: "proxy-login" } });
    await expect(open()).rejects.toThrow(/secret with the proxy's password doesn't exist/);
    expect(await api.call("browsers.list")).toEqual([]);
    await api.call("secrets.set", { body: { name: "proxy-login", value: PROXY_LOGIN, sites: [] } });
  });

  it("doesn't open with a password when the proxy is down, and without one lets pages fail", async () => {
    const down = `http://127.0.0.1:${await freePort()}`;
    await api.call("profiles.patch", { params: { name: "acct-a" }, body: { set: { proxy: down, proxySecret: "proxy-login" } } });
    await expect(open()).rejects.toThrow(/the proxy didn't answer/);
    expect(await api.call("browsers.list")).toEqual([]);

    await api.call("profiles.patch", { params: { name: "acct-a" }, body: { unset: ["proxySecret"] } });
    await open();
    const lan = lanAddress();
    lab.log.direct.length = 0;
    await withScript(async (page) => {
      await expect(page.goto(lab.at("down.test"))).rejects.toThrow(/ERR_PROXY_CONNECTION_FAILED/);
      if (lan) await expect(page.goto(lab.at(lan, "/network"))).rejects.toThrow(/ERR_PROXY_CONNECTION_FAILED/);
    });
    expect(lab.log.direct).toEqual([]);
    await close();
    await api.call("profiles.patch", { params: { name: "acct-a" }, body: { set: { proxy: lab.url, proxySecret: "proxy-login" } } });
  });

  it("speaks SOCKS5, with the proxy looking up the names", async () => {
    const socks = `socks5://127.0.0.1:${lab.socksPort}`;
    await api.call("profiles.patch", { params: { name: "acct-a" }, body: { set: { proxy: socks }, unset: ["proxySecret"] } });
    await open();
    await withScript(async (page) => {
      await page.goto(lab.at("socks.test"));
      expect(await page.locator("body").innerText()).toBe("at socks.test/");
    });
    await through(`SOCKS socks.test:${lab.sitePort}`);
    await close();
    await api.call("profiles.patch", { params: { name: "acct-a" }, body: { set: { proxy: lab.url, proxySecret: "proxy-login" } } });
  });

  it("stays on the proxy through a restart of the server and an ended licence", async () => {
    await open();
    await server.stop();
    await start();
    lab.log.refused.length = 0;
    await withScript(async (page) => {
      await page.goto(lab.at("after-restart.test"));
      expect(await page.locator("body").innerText()).toBe("at after-restart.test/");
    });
    expect(ours()).toEqual([]);
    await close();

    await api.call("licence.delete");
    expect((await open()).proxy).toBe(lab.url);
    await withScript(async (page) => {
      await page.goto(lab.at("no-licence.test"));
    });
    await through("no-licence.test");
    await close();
  });

  it("keeps the password out of command lines, environments, files, the log, events and answers", async () => {
    await open();
    const forms = [PROXY_PASSWORD, Buffer.from(PROXY_LOGIN).toString("base64")];
    const found: string[] = [];
    const search = (where: string, text: string | Buffer) => {
      for (const form of forms) if (text.includes(form)) found.push(where);
    };
    for (const pid of (await readdir("/proc")).filter((p) => /^\d+$/.test(p))) {
      // This test's own process knows the password.
      if (Number(pid) === process.pid) continue;
      for (const file of ["cmdline", "environ"]) {
        search(`/proc/${pid}/${file}`, await readFile(`/proc/${pid}/${file}`).catch(() => ""));
      }
    }
    await close();
    for (const entry of await readdir(home, { recursive: true, withFileTypes: true })) {
      if (!entry.isFile()) continue;
      const path = join(entry.parentPath, entry.name);
      search(path, await readFile(path).catch(() => ""));
    }
    search("the server's log", printed.join("\n"));
    search("events", JSON.stringify(await api.call("events.list", { query: { limit: 1000 } })));
    search("answers", JSON.stringify([answers, await api.call("profiles.get", { params: { name: "acct-a" } })]));
    expect(found).toEqual([]);
  });
});
