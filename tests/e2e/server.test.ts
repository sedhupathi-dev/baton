/**
 * End to end with a real Chrome on Xvfb: the server, the API client, profiles that keep their sign-in, restarts and
 * a simulated power cut. Skipped (with a reason) when Chrome or Xvfb isn't installed.
 */
import { execFile } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { type FixtureSite, startFixtureSite } from "@baton/fixture-site";
import { type RunningServer, runInit, startServer } from "@baton/server";
import type { Client } from "@baton/shared";
import { localClient } from "@baton/shared/socket";
import { chromium } from "playwright-core";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { missingPrerequisite, stopWatchdog, testDisplay } from "./helpers.ts";

const run = promisify(execFile);

const missing = missingPrerequisite();
if (missing) console.warn(`skipping the end-to-end tests: ${missing}`);
const alive = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

describe.skipIf(missing !== null)("server with real browsers", () => {
  let home: string;
  let site: FixtureSite;
  let server: RunningServer;
  let client: Client;
  let screen: Awaited<ReturnType<typeof testDisplay>>;

  const start = async () => {
    server = await startServer({ home, host: "127.0.0.1", port: 0, sweepIntervalMs: 60 * 60 * 1000, display: screen.display });
    client = localClient(join(home, "baton.sock"));
  };

  /** Connects to the profile's browser and returns its first page. */
  const page = async (port: number) => {
    const browser = await chromium.connectOverCDP(`http://127.0.0.1:${port}`);
    const p = browser.contexts()[0]?.pages()[0];
    if (!p) throw new Error("no page");
    return { browser, page: p };
  };

  beforeAll(async () => {
    home = await mkdtemp(join(tmpdir(), "baton-e2e-"));
    screen = await testDisplay();
    site = await startFixtureSite();
    await runInit({ home, host: "127.0.0.1", port: 4700, password: "a long password" });
    await start();
    await client.call("groups.create", { body: { name: "team" } });
    await client.call("profiles.create", { body: { name: "acct-a", group: "team" } });
  }, 30_000);

  afterAll(async () => {
    for (const b of (await client?.call("browsers.list").catch(() => [])) ?? []) {
      await client.call("browser.close", { params: { name: b.profile }, query: { force: true } }).catch(() => {});
    }
    await server?.stop();
    await stopWatchdog(home);
    screen?.stop();
    await site?.stop();
    await rm(home, { recursive: true, force: true });
  }, 60_000);

  it("answers the CLI on this machine through its socket, with no sign-in", async () => {
    // Not execFileSync: the server under test runs in this process and must keep answering.
    const { BATON_TOKEN: _, ...env } = process.env;
    const cli = async (...args: string[]) =>
      (
        await run("node", ["packages/baton/src/bin.ts", ...args, "--json"], {
          env: { ...env, BATON_HOME: home, BATON_URL: "", XDG_CONFIG_HOME: join(home, "no-config") },
        })
      ).stdout;
    expect(JSON.parse(await cli("profile", "list")).map((p: { name: string }) => p.name)).toEqual(["acct-a"]);
    // over the network, a token is refused while the remote API is off
    const res = await fetch(`${server.url}/api/groups`, { headers: { authorization: "Bearer bt_anything" } });
    expect(res.status).toBe(401);
  }, 30_000);

  it("opens a profile, signs in, and keeps the sign-in after closing and reopening", async () => {
    const { browser: opened } = await client.call("browser.open", { params: { name: "acct-a" }, body: {} });
    expect(opened.state).toBe("open");
    const port = opened.port ?? 0;
    const first = await page(port);
    expect(await first.page.evaluate(() => navigator.webdriver)).toBe(false);
    await first.page.goto(`${site.url}/login`);
    await first.page.getByLabel("Username").fill("demo");
    await first.page.getByLabel("Password").fill("demo123");
    await first.page.getByRole("button", { name: "Sign in" }).click();
    await first.page.waitForURL(`${site.url}/dashboard`);
    await first.browser.close();

    await client.call("browser.close", { params: { name: "acct-a" } });
    // An exited process lingers until Node reaps it, so give that a moment.
    await expect.poll(() => alive(opened.pid ?? 0)).toBe(false);

    const { browser: again } = await client.call("browser.open", { params: { name: "acct-a" }, body: {} });
    const second = await page(again.port ?? 0);
    await second.page.goto(`${site.url}/dashboard`);
    expect(second.page.url()).toBe(`${site.url}/dashboard`);
    await second.browser.close();
  }, 60_000);

  it("keeps the browser through a server restart and reattaches to it", async () => {
    const [before] = await client.call("browsers.list");
    await server.stop();
    expect(alive(before?.pid ?? 0)).toBe(true);
    await start();
    const [after] = await client.call("browsers.list");
    expect(after?.pid).toBe(before?.pid);
    expect((await client.call("events.list")).map((e) => e.type)).toContain("browser.reattached");
  }, 60_000);

  it("recovers from a power cut: forgets the dead browser, cleans its locks, opens again still signed in", async () => {
    const [before] = await client.call("browsers.list");
    const pid = before?.pid;
    if (!pid || pid <= 1) throw new Error(`expected an open browser before the power cut, got ${JSON.stringify(before)}`);
    await server.stop();
    process.kill(-pid, "SIGKILL"); // the whole browser, like a power cut would
    await new Promise((r) => setTimeout(r, 500));
    await start();
    expect(await client.call("browsers.list")).toEqual([]);
    const gone = (await client.call("events.list", { query: { limit: 1000 } })).filter((e) => e.type === "browser.gone");
    expect(gone.at(-1)).toMatchObject({ subject: "acct-a", data: { reason: "not running after the server started again" } });

    const { browser: reopened } = await client.call("browser.open", { params: { name: "acct-a" }, body: {} });
    const p = await page(reopened.port ?? 0);
    await p.page.goto(`${site.url}/dashboard`);
    expect(p.page.url()).toBe(`${site.url}/dashboard`);
    await p.browser.close();
  }, 60_000);
});
