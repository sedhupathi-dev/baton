/**
 * Takeover links, end to end, with a real server and Chrome: a link is copied on the run's page, opened on a phone,
 * and the run is taken over and resumed there. Skipped when Chrome or Xvfb is missing.
 *
 * With BATON_SHOTS=<folder>, pictures of the screens are left there.
 */
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type FixtureSite, startFixtureSite } from "@baton/fixture-site";
import { findChrome, type RunningServer, runInit, startServer } from "@baton/server";
import type { Client } from "@baton/shared";
import { localClient } from "@baton/shared/socket";
import { type Browser, chromium, type Page } from "playwright-core";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { missingPrerequisite, stopWatchdog, testDisplay } from "./helpers.ts";

const keys = await vi.hoisted(async () => (await import("@baton/server/testing")).testLicenceKeys());
vi.mock("../../packages/server/src/licence/public-keys.ts", () => ({ LICENCE_PUBLIC_KEYS: keys.publicKeys }));
vi.setConfig({ expect: { poll: { timeout: 30_000 } } });

const missing = missingPrerequisite();
if (missing) console.warn(`skipping the end-to-end tests: ${missing}`);

const PASSWORD = "a long password";
const SHOTS = process.env.BATON_SHOTS;
const PHONE = { width: 390, height: 844 };
const DESKTOP = { width: 1280, height: 800 };

describe.skipIf(missing !== null)("takeover links, with real Chrome", { timeout: 120_000 }, () => {
  let home: string;
  let site: FixtureSite;
  let server: RunningServer;
  let api: Client;
  let chrome: Browser;
  let screen: Awaited<ReturnType<typeof testDisplay>>;

  beforeAll(async () => {
    home = await mkdtemp(join(tmpdir(), "baton-links-e2e-"));
    screen = await testDisplay();
    site = await startFixtureSite();
    await runInit({ home, host: "127.0.0.1", port: 4700, password: PASSWORD });
    server = await startServer({ home, host: "127.0.0.1", port: 0, sweepIntervalMs: 60 * 60 * 1000, display: screen.display });
    api = localClient(join(home, "baton.sock"));
    await api.call("licence.set", { body: { key: keys.licence() } });
    await api.call("groups.create", { body: { name: "team" } });
    await api.call("profiles.create", { body: { name: "acct-a", group: "team" } });
    chrome = await chromium.launch({ executablePath: findChrome({ configured: process.env.BATON_CHROME }) });
    if (SHOTS) await mkdir(SHOTS, { recursive: true });
  }, 90_000);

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

  async function newPage(viewport: typeof PHONE): Promise<Page> {
    const context = await chrome.newContext({ viewport, permissions: ["clipboard-read", "clipboard-write"] });
    const page = await context.newPage();
    page.setDefaultTimeout(30_000);
    return page;
  }

  /** The screen as it is, at phone and desktop width, light and dark. */
  async function shots(page: Page, name: string) {
    if (!SHOTS) return;
    const before = page.viewportSize() ?? DESKTOP;
    for (const [width, viewport] of [
      ["phone", PHONE],
      ["desktop", DESKTOP],
    ] as const) {
      await page.setViewportSize(viewport);
      for (const scheme of ["light", "dark"] as const) {
        await page.emulateMedia({ colorScheme: scheme });
        await page.waitForTimeout(400);
        await page.screenshot({ path: join(SHOTS, `${name}-${width}-${scheme}.png`), fullPage: true });
      }
    }
    await page.setViewportSize(before);
    await page.emulateMedia({ colorScheme: "light" });
  }

  const waitingRun = async () => {
    const run = await api.call("runs.manual", { body: { profile: "acct-a", url: `${site.url}/login` } });
    await expect.poll(async () => (await api.call("runs.get", { params: { id: run.id } })).status).toBe("needs_takeover");
    return run.id;
  };
  const get = (id: string) => api.call("runs.get", { params: { id } });
  const noSecretLeft = (page: Page) => expect(page.url()).toBe(`${server.url}/link`);

  it("copies a link on the run's page, and takes the run over and resumes it from a phone", async () => {
    const id = await waitingRun();
    const admin = await newPage(DESKTOP);
    await admin.goto(`${server.url}/login`);
    await admin.getByLabel("Password", { exact: true }).fill(PASSWORD);
    await admin.getByRole("button", { name: "Sign in" }).click();
    await admin.waitForURL((u) => !u.pathname.endsWith("/login"));
    await admin.goto(`${server.url}/runs/${id}`);
    await admin.getByRole("button", { name: "Copy link" }).click();
    const url = await admin.getByLabel("Takeover link").inputValue();
    expect(url).toMatch(new RegExp(`^${server.url}/link#[\\w-]{43}$`));
    await shots(admin, "1-run-copy-link");

    const phone = await newPage(PHONE);
    await phone.goto(url);
    await phone.getByRole("heading", { name: "A run needs someone" }).waitFor();
    noSecretLeft(phone);
    await shots(phone, "2-link-sign-in");
    // A second tab of the same browser, which the link must not show.
    const open = (await api.call("browsers.list")).find((b) => b.profile === "acct-a");
    const profile = await chromium.connectOverCDP(`http://127.0.0.1:${open?.port}`);
    const other = await profile.contexts()[0]?.newPage();
    await other?.goto(`${site.url}/dashboard`);

    await phone.getByLabel("Password", { exact: true }).fill(PASSWORD);
    await phone.getByRole("button", { name: "Sign in and take over" }).click();
    await phone.getByText("You're in control.").waitFor();
    expect((await get(id)).controller?.name).toMatch(/^admin \(link [\w-]{8}\)$/);
    await phone.getByTestId("live-canvas").waitFor();
    // The tab strip is in the desktop layout; a phone's has a button for it only where there is more than one tab.
    await phone.setViewportSize(DESKTOP);
    await expect.poll(() => phone.getByRole("tab").count()).toBe(1);
    await phone.setViewportSize(PHONE);
    expect(await phone.getByRole("button", { name: /^Tabs/ }).count()).toBe(0);
    await shots(phone, "3-link-in-control");

    // A manual run is at its end already: resuming it finishes it.
    await phone.getByRole("button", { name: "Finish" }).click();
    await expect.poll(async () => (await get(id)).status).toBe("done");
    await phone.getByRole("heading", { name: "This link's session has ended" }).waitFor();
    await shots(phone, "4-link-ended");
    await profile.close();

    // As opened afresh: the same page with only another part after `#` loads nothing.
    await phone.goto("about:blank");
    await phone.goto(url);
    await phone.getByRole("heading", { name: "This link can't be used" }).waitFor();
    await shots(phone, "5-link-used");
  });

  it("takes over without a sign-in when that is on, and ends when the admin revokes it", async () => {
    await api.call("settings.patch", { body: { set: { linksWithoutSignIn: true } } });
    const id = await waitingRun();
    const { url } = await api.call("runs.link", { params: { id } });
    const phone = await newPage(PHONE);
    await phone.goto(url);
    await phone.getByRole("button", { name: "Take over", exact: true }).waitFor();
    await shots(phone, "6-link-no-sign-in");
    await phone.getByRole("button", { name: "Take over", exact: true }).click();
    await phone.getByText("You're in control.").waitFor();
    expect(await phone.getByRole("combobox", { name: "Resume at" }).count()).toBe(0);
    await phone.getByTestId("live-canvas").waitFor();
    // Still there after a reload, with no secret in the address.
    await phone.reload();
    await phone.getByText("You're in control.").waitFor();
    noSecretLeft(phone);

    const admin = await newPage(DESKTOP);
    await admin.goto(`${server.url}/login`);
    await admin.getByLabel("Password", { exact: true }).fill(PASSWORD);
    await admin.getByRole("button", { name: "Sign in" }).click();
    await admin.waitForURL((u) => !u.pathname.endsWith("/login"));
    // The same link again, in the browser that used it: it goes on.
    await phone.goto("about:blank");
    await phone.goto(url);
    await phone.getByRole("heading", { name: "You're already in" }).waitFor();
    await shots(phone, "9-link-again");
    await phone.getByRole("button", { name: "Go on" }).click();
    await phone.getByText("You're in control.").waitFor();
    await phone.getByTestId("live-canvas").waitFor();

    // Another link, in a browser that is signed in, while the first holds the run.
    const second = await api.call("runs.link", { params: { id } });
    await admin.goto(second.url);
    await admin.getByText("Someone is in control of this run right now.").waitFor();
    await admin.getByText("Signed in as").waitFor();
    await shots(admin, "10-link-signed-in");
    await admin.getByRole("button", { name: "Use another account" }).click();
    await admin.getByLabel("Password", { exact: true }).waitFor();
    await admin.goto(`${server.url}/settings#links`);
    await admin.getByText("In use").waitFor();
    await shots(admin, "7-settings-links");
    await admin.getByRole("listitem").filter({ hasText: "In use" }).getByRole("button", { name: "Revoke" }).click();
    await admin.getByRole("dialog").getByRole("button", { name: "Revoke" }).click();
    await phone.getByRole("heading", { name: "This link's session has ended" }).waitFor();
    await expect.poll(async () => (await get(id)).controller).toBeNull();
    await admin.goto(`${server.url}/settings`);
    await admin.getByRole("switch", { name: "Takeover links without sign-in" }).waitFor();
    await shots(admin, "8-settings-general");
  });
});
