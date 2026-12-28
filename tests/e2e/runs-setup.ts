/**
 * What the end-to-end tests of runs share: the real server, the test site, and one profile (`acct-a`) with a real
 * Chrome. Each test file has its own, so the files can run at the same time.
 */
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { type FixtureSite, startFixtureSite } from "@baton/fixture-site";
import { type RunningServer, runInit, type ServerOptions, startServer } from "@baton/server";
import type { Client, RunDetail } from "@baton/shared";
import { localClient } from "@baton/shared/socket";
import { chromium } from "playwright-core";
import { afterAll, beforeAll, expect } from "vitest";
import { stopWatchdog, testDisplay } from "./helpers.ts";

export const EXAMPLE = resolve("examples/upload-listing/upload-listing.ts");

export let home: string;
export let site: FixtureSite;
export let server: RunningServer;
export let api: Client;
let screen: Awaited<ReturnType<typeof testDisplay>>;

export const listing = (title: string) => ({ title, price: 450, category: "Home > Decor" });
export const start = (listings: ReturnType<typeof listing>[]) =>
  api.call("runs.start", {
    body: { automation: "upload-listing", profile: "acct-a", input: { site: site.url, listings }, pace: "brisk" },
  });
export const messages = async (id: string) => (await api.call("runs.log", { params: { id } })).lines.map((l) => l.message);
export const listings = async () =>
  ((await (await fetch(`${site.url}/__state`)).json()) as { listings: { id: string; title: string }[] }).listings;
/** Waits until the run leaves queued/running. */
export async function settled(id: string): Promise<RunDetail> {
  await expect
    .poll(async () => (await api.call("runs.get", { params: { id } })).status, { timeout: 60_000 })
    .not.toMatch(/^(queued|running)$/);
  return api.call("runs.get", { params: { id } });
}
/** Waits until a run that was waiting is done (it resumes by itself). */
export async function done(id: string): Promise<RunDetail> {
  await expect.poll(async () => (await api.call("runs.get", { params: { id } })).status, { timeout: 60_000 }).toBe("done");
  return api.call("runs.get", { params: { id } });
}
/** The pages of the profile's browser, read over CDP. */
export async function withBrowser<T>(
  fn: (pages: import("playwright-core").Page[], context: import("playwright-core").BrowserContext) => Promise<T>,
) {
  const b = (await api.call("browsers.list")).find((x) => x.profile === "acct-a");
  if (!b?.port) throw new Error("acct-a has no open browser");
  const browser = await chromium.connectOverCDP(`http://127.0.0.1:${b.port}`);
  try {
    const context = browser.contexts()[0];
    if (!context) throw new Error("no context");
    return await fn(context.pages(), context);
  } finally {
    // Only the connection: the browser keeps running.
    await browser.close().catch(() => {});
  }
}
export const scenario = (s: Record<string, unknown>) =>
  fetch(`${site.url}/__scenario`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(s) });

/** Set by `useBaton`: where messages go instead of the real services. */
let outbound: ServerOptions["outbound"];

export async function startBaton() {
  const options = { home, host: "127.0.0.1", port: 0, sweepIntervalMs: 60 * 60 * 1000, display: screen.display };
  server = await startServer({ ...options, ...(outbound ? { outbound } : {}) });
  api = localClient(join(home, "baton.sock"));
}

/** Signs in on the tab a run left on the sign-in page, as a person would in the live view. */
export const signIn = () =>
  withBrowser(async (pages) => {
    const tab = pages.find((p) => p.url().endsWith("/login"));
    if (!tab) throw new Error(`no sign-in tab among ${pages.map((p) => p.url()).join(", ")}`);
    await tab.getByLabel("Username").fill("demo");
    await tab.getByLabel("Password").fill("demo123");
    await tab.getByRole("button", { name: "Sign in" }).click();
    await tab.waitForURL("**/dashboard");
  });

/**
 * Starts all of it before the file's tests, and stops it after them. Call it inside `describe`. A file that sets up
 * channels passes `sendTo`: the server reads it when it's built, so it can't be changed later.
 */
export function useBaton(sendTo?: () => Promise<ServerOptions["outbound"]>) {
  beforeAll(async () => {
    outbound = await sendTo?.();
    home = await mkdtemp(join(tmpdir(), "baton-runs-e2e-"));
    screen = await testDisplay();
    site = await startFixtureSite();
    await runInit({ home, host: "127.0.0.1", port: 4700, password: "a long password" });
    await startBaton();
    await api.call("groups.create", { body: { name: "team" } });
    await api.call("profiles.create", { body: { name: "acct-a", group: "team" } });
  }, 60_000);

  afterAll(async () => {
    for (const r of (await api?.call("runs.list").catch(() => null))?.runs ?? []) {
      if (["queued", "running", "needs_takeover"].includes(r.status)) await api.call("runs.stop", { params: { id: r.id } }).catch(() => {});
    }
    for (const b of (await api?.call("browsers.list").catch(() => [])) ?? []) {
      await api.call("browser.close", { params: { name: b.profile }, query: { force: true } }).catch(() => {});
    }
    await server?.stop();
    await stopWatchdog(home);
    screen?.stop();
    await site?.stop();
    await rm(home, { recursive: true, force: true });
  }, 60_000);
}
