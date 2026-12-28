/**
 * The web UI from outside: a real browser at https://baton.example.com, through a small TLS proxy that says the
 * request comes from a public address. Skipped when Chrome or Xvfb is missing.
 */
import { execFileSync } from "node:child_process";
import { createHash, X509Certificate } from "node:crypto";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { request } from "node:http";
import { createServer, type Server } from "node:https";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { Duplex } from "node:stream";
import { type FixtureSite, startFixtureSite } from "@baton/fixture-site";
import { findChrome, type RunningServer, runInit, startServer, waitFor } from "@baton/server";
import type { Client } from "@baton/shared";
import { localClient } from "@baton/shared/socket";
import { type Browser, chromium, type Page } from "playwright-core";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { missingPrerequisite, stopWatchdog, testDisplay } from "./helpers.ts";

const missing = missingPrerequisite();
if (missing) console.warn(`skipping the end-to-end tests: ${missing}`);
const PASSWORD = "a long password";
const NAME = "baton.example.com";
/** The address the proxy says the browser has: a documentation address, outside every private range. */
const CLIENT = "203.0.113.7";

/** A reverse proxy as docs/remote-access.md wants one: TLS, and X-Forwarded-For, -Proto and -Host set by it alone. */
async function tlsProxy(dir: string, target: () => number) {
  const key = join(dir, "key.pem");
  const cert = join(dir, "cert.pem");
  execFileSync(
    "openssl",
    ["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-days", "1", "-subj", `/CN=${NAME}`, "-keyout", key, "-out", cert],
    { stdio: "ignore" },
  );
  const open = new Set<Duplex>();
  const server: Server = createServer({ key: await readFile(key), cert: await readFile(cert) });
  const forwarded = (headers: NodeJS.Dict<string | string[]>) => ({
    ...headers,
    "x-forwarded-for": CLIENT,
    "x-forwarded-proto": "https",
    "x-forwarded-host": headers.host,
  });
  const to = (req: { method?: string | undefined; url?: string | undefined; headers: NodeJS.Dict<string | string[]> }) =>
    request({ host: "127.0.0.1", port: target(), method: req.method, path: req.url, headers: forwarded(req.headers) });
  server.on("request", (req, res) => {
    const upstream = to(req);
    upstream.on("response", (answer) => {
      res.writeHead(answer.statusCode ?? 502, answer.headers);
      answer.pipe(res);
    });
    upstream.on("error", () => res.destroy());
    req.pipe(upstream);
  });
  server.on("upgrade", (req, socket: Duplex) => {
    const upstream = to(req);
    open.add(socket);
    socket.on("error", () => {});
    upstream.on("upgrade", (answer, other, head) => {
      open.add(other);
      other.on("error", () => socket.destroy());
      socket.on("close", () => other.destroy());
      other.on("close", () => socket.destroy());
      const lines = answer.rawHeaders.reduce((all, v, i) => (i % 2 ? `${all}: ${v}\r\n` : `${all}${v}`), "");
      socket.write(`HTTP/1.1 101 Switching Protocols\r\n${lines}\r\n`);
      socket.write(head);
      other.pipe(socket).pipe(other);
    });
    upstream.on("response", (answer) => socket.end(`HTTP/1.1 ${answer.statusCode} Refused\r\n\r\n`));
    upstream.on("error", () => socket.destroy());
    upstream.end();
  });
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  // Lets Chrome trust exactly this key. Overriding certificate errors instead fails now and then on a busy machine.
  const spki = new X509Certificate(await readFile(cert)).publicKey.export({ type: "spki", format: "der" });
  return {
    fingerprint: createHash("sha256").update(spki).digest("base64"),
    port: (server.address() as AddressInfo).port,
    async close() {
      for (const socket of open) socket.destroy();
      server.closeAllConnections();
      await new Promise<void>((done) => server.close(() => done()));
    },
  };
}

describe.skipIf(missing !== null)("web UI from outside, through a TLS proxy", () => {
  let home: string;
  let server: RunningServer;
  let proxy: Awaited<ReturnType<typeof tlsProxy>>;
  let api: Client;
  let browser: Browser;
  let page: Page;
  let screen: Awaited<ReturnType<typeof testDisplay>>;
  let url: string;
  let runId: string;
  let site: FixtureSite;
  /** What the browser refused because of the Content-Security-Policy. */
  const violations: string[] = [];

  beforeAll(async () => {
    home = await mkdtemp(join(tmpdir(), "baton-remote-e2e-"));
    // Its own copy of the web UI: web.test.ts rebuilds packages/web/dist while other files run.
    const webRoot = join(home, "web");
    execFileSync("pnpm", ["-C", "packages/web", "exec", "vite", "build", "--outDir", webRoot], { stdio: "ignore" });
    screen = await testDisplay();
    proxy = await tlsProxy(home, () => Number(new URL(server.url).port));
    url = `https://${NAME}:${proxy.port}`;
    await runInit({ home, host: "127.0.0.1", port: 4700, password: PASSWORD });
    server = await startServer({
      home,
      host: "127.0.0.1",
      port: 0,
      trustedProxies: ["127.0.0.1"],
      publicUrl: url,
      sweepIntervalMs: 500,
      display: screen.display,
      webRoot,
    });
    api = localClient(join(home, "baton.sock"));
    await api.call("groups.create", { body: { name: "team" } });
    await api.call("profiles.create", { body: { name: "acct-a", group: "team" } });
    // A run that hands over, so that its page has a screenshot and the live view something to show.
    site = await startFixtureSite({});
    await api.call("automations.add", { body: { path: resolve("tests/e2e/automations/handover-then-download.ts") } });
    const input = { site: site.url, saveTo: join(home, "report.txt") };
    runId = (await api.call("runs.start", { body: { automation: "handover-then-download", profile: "acct-a", input } })).id;
    await waitFor(
      "the run to hand over",
      async () => {
        const run = await api.call("runs.get", { params: { id: runId } });
        return run.status === "needs_takeover" ? run : undefined;
      },
      { timeoutMs: 60_000 },
    );
    browser = await chromium.launch({
      executablePath: findChrome({ configured: process.env.BATON_CHROME }),
      headless: true,
      args: [
        `--host-resolver-rules=MAP ${NAME} 127.0.0.1`,
        "--no-proxy-server",
        `--ignore-certificate-errors-spki-list=${proxy.fingerprint}`,
      ],
    });
    const context = await browser.newContext({ viewport: { width: 1400, height: 1000 } });
    await context.addInitScript(() => {
      document.addEventListener("securitypolicyviolation", (e) =>
        console.error(`Content Security Policy violation: ${e.violatedDirective} ${e.blockedURI}`),
      );
    });
    page = await context.newPage();
    page.on("console", (m) => {
      if (/content.security.policy/i.test(m.text())) violations.push(`${page.url()}: ${m.text()}`);
    });
  }, 90_000);

  afterAll(async () => {
    await browser?.close().catch(() => {});
    for (const b of (await api?.call("browsers.list").catch(() => [])) ?? []) {
      await api.call("browser.close", { params: { name: b.profile }, query: { force: true } }).catch(() => {});
    }
    await server?.stop();
    await proxy?.close();
    await stopWatchdog(home);
    screen?.stop();
    await site?.stop();
    await rm(home, { recursive: true, force: true });
  }, 60_000);

  const session = async () => (await page.context().cookies()).filter((c) => c.name.includes("baton_session"));
  /** Waits until the live view's canvas shows something other than nothing. */
  const picture = () =>
    expect
      .poll(
        () =>
          page.getByTestId("live-canvas").evaluate((c) => {
            const canvas = c as HTMLCanvasElement;
            const data = canvas.getContext("2d")?.getImageData(0, 0, canvas.width, canvas.height).data;
            return !!data?.some((v) => v !== 0);
          }),
        { timeout: 20_000 },
      )
      .toBe(true);

  it("signs in and gets a __Host- cookie that only https sends", async () => {
    const answer = await page.goto(`${url}/login`);
    expect(answer?.headers()["content-security-policy"]).toContain("script-src 'self'");
    expect(answer?.headers()["strict-transport-security"]).toBeTruthy();
    await page.getByLabel("Password", { exact: true }).fill(PASSWORD);
    await page.getByRole("button", { name: "Sign in" }).click();
    await page.waitForURL(/\/runs/);
    expect(await session()).toMatchObject([
      { name: "__Host-baton_session", secure: true, httpOnly: true, sameSite: "Strict", path: "/", domain: NAME },
    ]);
  }, 60_000);

  it("shows the live view over wss", async () => {
    const socket = page.waitForEvent("websocket");
    await page.goto(`${url}/profiles/acct-a/live`);
    expect((await socket).url()).toBe(`wss://${NAME}:${proxy.port}/api/live/acct-a`);
    await picture();
  }, 60_000);

  it("visits every page without a Content-Security-Policy complaint", async () => {
    const pages = [
      "/runs",
      `/runs/${runId}`,
      "/automations",
      "/profiles",
      "/profiles/acct-a",
      "/profiles/acct-a/live",
      "/groups/team",
      "/events",
      "/trash",
      "/settings",
    ];
    for (const path of pages) {
      await page.goto(`${url}${path}`);
      await page.locator("main h1, main h2, main [data-testid=live-canvas]").first().waitFor();
      await page.waitForLoadState("networkidle");
      if (path === `/runs/${runId}`) await expect.poll(() => page.locator('img[alt^="Screenshot"]').count()).toBeGreaterThan(0);
      if (path.endsWith("/live")) await picture();
    }
    await page.goto(`${url}/settings`);
    for (const tab of await page.getByRole("tab").all()) {
      await tab.click();
      await page.waitForLoadState("networkidle");
    }
    expect(violations).toEqual([]);
  }, 90_000);

  it("drops a live view that sends more than an upload could be", async () => {
    await page.goto(`${url}/runs`);
    const codes = await page.evaluate(async () => {
      const send = (bytes: number) =>
        new Promise<number>((resolve) => {
          const ws = new WebSocket(`wss://${location.host}/api/live/acct-a`);
          ws.onopen = () => {
            ws.send("x".repeat(bytes));
            setTimeout(() => ws.close(1000), 2000);
          };
          ws.onclose = (e) => resolve(e.code);
        });
      return [await send(34 * 1024 * 1024), await send(36 * 1024 * 1024)];
    });
    expect(codes).toEqual([1000, 1009]);
  }, 60_000);

  it("closes the live view when the session ends", async () => {
    await page.goto(`${url}/profiles/acct-a/live`);
    await picture();
    const db = new DatabaseSync(join(home, "baton.db"));
    db.exec("UPDATE tokens SET created_at = '2020-01-01T00:00:00.000Z' WHERE kind = 'session'");
    db.close();
    await page.waitForURL(/\/login$/, { timeout: 30_000 });
    expect(violations).toEqual([]);
  }, 60_000);

  it("signs out and leaves no cookie", async () => {
    await page.getByLabel("Password", { exact: true }).fill(PASSWORD);
    await page.getByRole("button", { name: "Sign in" }).click();
    await page.waitForURL((u) => !u.pathname.endsWith("/login"));
    await page.locator(".account-button").click();
    await page.getByRole("menuitem", { name: "Sign out" }).click();
    await page.waitForURL(/\/login$/);
    expect(await session()).toEqual([]);
    expect(violations).toEqual([]);
  }, 60_000);
});
