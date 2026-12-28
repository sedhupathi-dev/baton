/**
 * Users and roles, end to end, with a real server and Chrome: an admin adds an operator in the web UI; the operator
 * signs in, takes over a run, solves it in the live view and resumes it. Skipped when Chrome or Xvfb is missing.
 */
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { type FixtureSite, startFixtureSite } from "@baton/fixture-site";
import { findChrome, type RunningServer, runInit, startServer } from "@baton/server";
import type { Client } from "@baton/shared";
import { localClient } from "@baton/shared/socket";
import { type Browser, chromium, type Page } from "playwright-core";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { missingPrerequisite, stopWatchdog, testDisplay } from "./helpers.ts";

// Operators need a team licence: the server under test trusts a key pair made here.
const keys = await vi.hoisted(async () => (await import("@baton/server/testing")).testLicenceKeys());
vi.mock("../../packages/server/src/licence/public-keys.ts", () => ({ LICENCE_PUBLIC_KEYS: keys.publicKeys }));
vi.setConfig({ expect: { poll: { timeout: 30_000 } } });

const missing = missingPrerequisite();
if (missing) console.warn(`skipping the end-to-end tests: ${missing}`);

const ADMIN_PASSWORD = "a long password";
const PASSWORD = "another long password";

describe.skipIf(missing !== null)("users and roles, with real Chrome", { timeout: 120_000 }, () => {
  let home: string;
  let site: FixtureSite;
  let server: RunningServer;
  let api: Client;
  let chrome: Browser;
  let screen: Awaited<ReturnType<typeof testDisplay>>;

  beforeAll(async () => {
    home = await mkdtemp(join(tmpdir(), "baton-users-e2e-"));
    screen = await testDisplay();
    site = await startFixtureSite();
    await runInit({ home, host: "127.0.0.1", port: 4700, password: ADMIN_PASSWORD });
    server = await startServer({ home, host: "127.0.0.1", port: 0, sweepIntervalMs: 60 * 60 * 1000, display: screen.display });
    api = localClient(join(home, "baton.sock"));
    await api.call("groups.create", { body: { name: "team" } });
    await api.call("profiles.create", { body: { name: "acct-a", group: "team" } });
    await api.call("automations.add", { body: { path: resolve("examples/upload-listing/upload-listing.ts") } });
    chrome = await chromium.launch({ executablePath: findChrome({ configured: process.env.BATON_CHROME }) });
    await signInToSite();
  }, 90_000);

  /** The profile is signed in to the site beforehand, so the run stops on the captcha and nothing else. */
  async function signInToSite() {
    await api.call("browser.open", { params: { name: "acct-a" }, body: {} });
    const port = (await api.call("browsers.list")).find((b) => b.profile === "acct-a")?.port;
    const profile = await chromium.connectOverCDP(`http://127.0.0.1:${port}`);
    const tab = profile.contexts()[0]?.pages()[0];
    if (!tab) throw new Error("no page");
    await tab.goto(`${site.url}/login`);
    await tab.locator("#username").fill("demo");
    await tab.locator("#password").fill("demo123");
    await tab.locator("#password").press("Enter");
    await tab.waitForURL(`${site.url}/dashboard`);
    await profile.close();
    await api.call("browser.close", { params: { name: "acct-a" }, query: { force: true } });
  }

  afterAll(async () => {
    await chrome?.close();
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
  }, 90_000);

  async function newPage(): Promise<Page> {
    const page = await (await chrome.newContext()).newPage();
    page.setDefaultTimeout(30_000);
    return page;
  }

  const scenario = (captcha: boolean) =>
    fetch(`${site.url}/__scenario`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ captcha }),
    });

  it("lets an admin add an operator, who takes over a run, solves it in the live view and resumes it", async () => {
    const admin = await newPage();
    await admin.goto(`${server.url}/login`);
    await admin.getByLabel("Password", { exact: true }).fill(ADMIN_PASSWORD);
    await admin.getByRole("button", { name: "Sign in" }).click();
    await admin.waitForURL((u) => !u.pathname.endsWith("/login"));

    await admin.goto(`${server.url}/settings#users`);
    await admin.getByRole("button", { name: "Enter a key" }).click();
    const licence = admin.getByRole("dialog", { name: "Enter a licence key" });
    await licence.getByLabel("Licence key").fill(keys.licence());
    await licence.getByRole("button", { name: "Save key" }).click();
    await admin.getByText("Example Team").waitFor();

    await admin.getByRole("button", { name: "+ Add user" }).click();
    const add = admin.getByRole("dialog", { name: "Add user" });
    await add.getByLabel("Name").fill("olive");
    await add.getByLabel("Password", { exact: true }).fill(PASSWORD);
    await add.getByRole("button", { name: "Add user" }).click();
    await admin.getByRole("button", { name: "Actions for olive" }).waitFor();

    // A run that stops on a captcha.
    await scenario(true);
    const input = { site: site.url, listings: [{ title: "Cane chair", price: 900, category: "Home > Decor" }] };

    const operator = await newPage();
    await operator.goto(`${server.url}/login`);
    await operator.getByLabel("Password", { exact: true }).fill(PASSWORD);
    await operator.getByRole("button", { name: "Sign in" }).click();
    // Now there are two users, so the page asks who, keeping the password.
    await operator.getByLabel("Name").fill("olive");
    await operator.getByRole("button", { name: "Sign in" }).click();
    await operator.waitForURL(`${server.url}/runs`);
    expect(await operator.getByRole("link", { name: "Settings" }).count()).toBe(0);

    const { id } = await api.call("runs.start", { body: { automation: "upload-listing", profile: "acct-a", input, pace: "brisk" } });
    const status = async () => (await api.call("runs.get", { params: { id } })).status;
    await expect.poll(status).toBe("needs_takeover");

    await operator.goto(`${server.url}/runs/${id}`);
    await operator.getByRole("button", { name: "Take control" }).click();
    // Taking control goes straight to the browser.
    await operator.waitForURL(`${server.url}/profiles/acct-a/live`);
    const bar = operator.getByRole("status", { name: "Who is in control" });
    await expect.poll(() => bar.textContent()).toMatch(/You're in control of run r_/);
    expect(await operator.getByRole("button", { name: "New tab" }).count()).toBe(0);

    // The profile's own browser, read over CDP only to find where to click.
    const open = (await api.call("browsers.list")).find((b) => b.profile === "acct-a");
    const profile = await chromium.connectOverCDP(`http://127.0.0.1:${open?.port}`);
    try {
      const tab = profile
        .contexts()[0]
        ?.pages()
        .find((p) => p.url().startsWith(site.url));
      if (!tab) throw new Error("no run tab");
      await scenario(false);
      const box = await tab.locator("#captcha button").boundingBox();
      const size = await tab.evaluate(() => ({ w: window.innerWidth, h: window.innerHeight }));
      const canvas = operator.getByTestId("live-canvas");
      await expect.poll(async () => (await operator.getByLabel("Address").inputValue()).startsWith(site.url)).toBe(true);
      const view = await canvas.boundingBox();
      if (!box || !view) throw new Error("can't find the captcha or the picture");
      await operator.mouse.click(
        view.x + ((box.x + box.width / 2) / size.w) * view.width,
        view.y + ((box.y + box.height / 2) / size.h) * view.height,
      );
      await expect.poll(() => bar.textContent()).toMatch(/Solved\./);
    } finally {
      await profile.close();
    }
    await bar.getByRole("button", { name: "Resume now" }).click();
    await expect.poll(status, { timeout: 60_000 }).toBe("done");
    const events = await api.call("events.list", { query: { limit: 200 } });
    expect(JSON.stringify(events)).toContain("olive");
  });

  it("fits a 360 px screen: the sign-in page, and the Users tab is in view when it's chosen", async () => {
    const page = await newPage();
    await page.setViewportSize({ width: 360, height: 740 });
    const sideways = () => page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
    await page.goto(`${server.url}/login`);
    await page.getByLabel("Password", { exact: true }).waitFor();
    expect(await sideways()).toBeLessThanOrEqual(0);
    await page.getByLabel("Password", { exact: true }).fill(ADMIN_PASSWORD);
    await page.getByRole("button", { name: "Sign in" }).click();
    // The test before added a second user.
    await page.getByLabel("Name").fill("admin");
    await page.getByRole("button", { name: "Sign in" }).click();
    await page.waitForURL((u) => !u.pathname.endsWith("/login"));
    await page.goto(`${server.url}/settings#users`);
    const tab = page.getByRole("tab", { name: "Users" });
    await expect
      .poll(async () => {
        const box = await tab.boundingBox();
        return box !== null && box.x >= 0 && box.x + box.width <= 360;
      })
      .toBe(true);
    expect(await sideways()).toBeLessThanOrEqual(0);
  });

  it("lays out the grace days' callout with its close button beside the text", async () => {
    // A key can only be saved before it ends.
    await api.call("licence.set", { body: { key: keys.licence({ expiresAt: new Date(Date.now() + 3000).toISOString() }) } });
    await expect.poll(async () => (await api.call("licence.get")).state).toBe("grace");
    const page = await newPage();
    await page.goto(`${server.url}/login`);
    await page.getByLabel("Password", { exact: true }).fill(ADMIN_PASSWORD);
    await page.getByRole("button", { name: "Sign in" }).click();
    await page.getByLabel("Name").fill("admin");
    await page.getByRole("button", { name: "Sign in" }).click();
    const close = page.getByRole("button", { name: "Close for a day" });
    const text = await page.getByText("The team licence ended on").boundingBox();
    const button = await close.boundingBox();
    const heading = await page.getByRole("heading", { name: "Runs", level: 1 }).boundingBox();
    if (!text || !button || !heading) throw new Error("no callout");
    expect(button.x).toBeGreaterThanOrEqual(text.x + text.width);
    expect(button.y).toBeLessThan(text.y + text.height);
    // In line with the page under it, with room in between.
    const callout = await page.locator(".licence-callout").boundingBox();
    expect(callout?.x).toBe(heading.x);
    expect(heading.y - ((callout?.y ?? 0) + (callout?.height ?? 0))).toBeGreaterThanOrEqual(8);
    await close.click();
    await expect.poll(() => close.count()).toBe(0);
  });
});
