/**
 * The web UI end to end: a test-controlled browser (the "viewer") uses baton's web UI like a person would, and
 * drives a profile's browser through the live view. The profile's browser is read over CDP only to find where
 * elements are and to check results. Skipped when Chrome or Xvfb is missing.
 */
import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { type FixtureSite, startFixtureSite } from "@baton/fixture-site";
import { findChrome, type RunningServer, runInit, startServer } from "@baton/server";
import type { Client, ViewerMessage } from "@baton/shared";
import { localClient } from "@baton/shared/socket";
import { type Browser, chromium, type Page, type Response } from "playwright-core";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { missingPrerequisite, stopWatchdog, testDisplay } from "./helpers.ts";

const missing = missingPrerequisite();
if (missing) console.warn(`skipping the end-to-end tests: ${missing}`);
const PASSWORD = "a long password";

describe.skipIf(missing !== null)("web UI and live view", () => {
  let home: string;
  let site: FixtureSite;
  let server: RunningServer;
  let api: Client;
  let viewerBrowser: Browser;
  let viewer: Page;
  /** The profile's own browser, read over CDP to find elements and check results. */
  let profile: { browser: Browser; page: () => Page } | null = null;
  let screen: Awaited<ReturnType<typeof testDisplay>>;

  async function connectProfile(name: string) {
    await profile?.browser.close().catch(() => {});
    const b = (await api.call("browsers.list")).find((x) => x.profile === name);
    if (!b?.port) throw new Error(`${name} has no open browser`);
    const browser = await chromium.connectOverCDP(`http://127.0.0.1:${b.port}`);
    // Playwright dismisses dialogs nobody listens for; listening (and doing nothing) leaves them to the live view.
    const leaveDialogs = (p: Page) => p.on("dialog", () => {});
    for (const p of browser.contexts()[0]?.pages() ?? []) leaveDialogs(p);
    browser.contexts()[0]?.on("page", leaveDialogs);
    profile = {
      browser,
      page: () => {
        const pages = browser.contexts()[0]?.pages() ?? [];
        const p = pages.at(0);
        if (!p) throw new Error("no page");
        return p;
      },
    };
  }

  /** Clicks where `selector` is in the profile's page (or `on`), by clicking that spot on the live view's canvas. */
  async function clickInLive(selector: string, on?: Page) {
    const target = on ?? profile?.page();
    if (!target) throw new Error("not connected to the profile");
    const box = await target.locator(selector).boundingBox();
    const size = await target.evaluate(() => ({ w: window.innerWidth, h: window.innerHeight }));
    const canvas = await viewer.getByTestId("live-canvas").boundingBox();
    if (!box || !canvas) throw new Error(`can't find ${selector} or the canvas`);
    const x = canvas.x + ((box.x + box.width / 2) / size.w) * canvas.width;
    const y = canvas.y + ((box.y + box.height / 2) / size.h) * canvas.height;
    // Baton's own dialog stays over the picture until the browser says the page's dialog is closed.
    await expect.poll(() => viewer.getByRole("dialog").count()).toBe(0);
    await viewer.mouse.click(x, y);
  }

  /** Every kind of input a viewer can send; each would change the page, the URL or the tabs if it got through. */
  const INPUT: ViewerMessage[] = [
    { type: "mouse", event: "down", x: 200, y: 200, button: "left", clicks: 1, modifiers: 0 },
    { type: "mouse", event: "up", x: 200, y: 200, button: "left", clicks: 1, modifiers: 0 },
    { type: "key", event: "down", key: "a", code: "KeyA", modifiers: 0 },
    { type: "wheel", x: 200, y: 200, dx: 0, dy: 300, modifiers: 0 },
    { type: "paste", text: "typed by someone watching" },
    { type: "navigate", url: "about:blank" },
    { type: "history", action: "back" },
    { type: "history", action: "stop" },
    { type: "tab", action: "new" },
  ];

  /**
   * Another signed-in person with the live view of acct-a open, talking to the server's WebSocket directly (the web
   * page wouldn't even send input while watching; this checks the server refuses it).
   */
  async function secondViewer() {
    const context = await viewerBrowser.newContext();
    const page = await context.newPage();
    await page.goto(`${server.url}/login`);
    await page.getByLabel("Password", { exact: true }).fill(PASSWORD);
    await page.getByRole("button", { name: "Sign in" }).click();
    await page.waitForURL((u) => !u.pathname.endsWith("/login"));
    await page.evaluate(
      () =>
        new Promise<void>((resolve, reject) => {
          const w = window as unknown as { live: WebSocket; got: { type: string; message?: string; control?: unknown }[] };
          w.got = [];
          w.live = new WebSocket(`ws://${location.host}/api/live/acct-a`);
          w.live.onmessage = (e) => typeof e.data === "string" && w.got.push(JSON.parse(e.data));
          w.live.onopen = () => resolve();
          w.live.onerror = () => reject(new Error("the live view didn't open"));
        }),
    );
    type Got = { type: string; message?: string; control?: unknown }[];
    const got = () => page.evaluate(() => (window as unknown as { got: Got }).got);
    return {
      lastControl: async () => (await got()).findLast((m) => m.type === "control")?.control ?? null,
      /** Sends every kind of input; the refusals that came back, one per message. */
      async tryInput(): Promise<string[]> {
        const seen = (await got()).length;
        await page.evaluate((all) => {
          const w = window as unknown as { live: WebSocket };
          for (const m of all) w.live.send(JSON.stringify(m));
        }, INPUT);
        await expect.poll(async () => (await got()).slice(seen).filter((m) => m.type === "error").length).toBe(INPUT.length);
        return (await got())
          .slice(seen)
          .filter((m) => m.type === "error")
          .map((m) => m.message ?? "");
      },
      close: () => context.close(),
    };
  }

  const profileUrl = () => profile?.page().url() ?? "";
  const resultText = () => profile?.page().locator("#result").textContent() ?? Promise.resolve("");
  const selectDialogsHeading = async () => {
    for (let attempt = 0; attempt < 10; attempt++) {
      try {
        await profile?.page().evaluate(() => {
          const heading = document.querySelector("h1");
          if (!heading) throw new Error("no heading");
          const range = document.createRange();
          range.selectNodeContents(heading);
          const selection = window.getSelection();
          selection?.removeAllRanges();
          selection?.addRange(range);
        });
        return;
      } catch (error) {
        if (!/navigation|context was destroyed/i.test(String(error))) throw error;
        await new Promise((resolve) => setTimeout(resolve, 100));
      }
    }
    throw new Error("the profile page didn't settle for text selection");
  };

  beforeAll(async () => {
    execFileSync("pnpm", ["-C", "packages/web", "build"], { stdio: "ignore" });
    home = await mkdtemp(join(tmpdir(), "baton-web-e2e-"));
    screen = await testDisplay();
    site = await startFixtureSite({ scenario: { otp: true } });
    await runInit({ home, host: "127.0.0.1", port: 4700, password: PASSWORD });
    server = await startServer({ home, host: "127.0.0.1", port: 0, sweepIntervalMs: 60 * 60 * 1000, display: screen.display });
    api = localClient(join(home, "baton.sock"));
    viewerBrowser = await chromium.launch({ executablePath: findChrome({ configured: process.env.BATON_CHROME }), headless: true });
    viewer = await viewerBrowser.newPage({ viewport: { width: 1400, height: 1000 } });
  }, 60_000);

  afterAll(async () => {
    await profile?.browser.close().catch(() => {});
    await viewerBrowser?.close().catch(() => {});
    for (const b of (await api?.call("browsers.list").catch(() => [])) ?? []) {
      await api.call("browser.close", { params: { name: b.profile }, query: { force: true } }).catch(() => {});
    }
    await server?.stop();
    await stopWatchdog(home);
    screen?.stop();
    await site?.stop();
    await rm(home, { recursive: true, force: true });
  }, 60_000);

  it("signs in, creates a group and a profile", async () => {
    await viewer.goto(`${server.url}/profiles`);
    await viewer.waitForURL(/\/login$/);
    await viewer.getByLabel("Password", { exact: true }).fill(PASSWORD);
    await viewer.getByRole("button", { name: "Sign in" }).click();
    await viewer.waitForURL(/\/profiles$/);

    await viewer.getByRole("button", { name: "New group" }).click();
    await viewer.getByLabel("Name").fill("team");
    await viewer.getByRole("button", { name: "Create group" }).click();
    await viewer.getByRole("button", { name: "New profile" }).click();
    await viewer.getByLabel("Name").fill("acct-a");
    await viewer.getByRole("button", { name: "Create profile" }).click();
    await expect.poll(() => viewer.getByRole("region", { name: "Group team" }).textContent()).toContain("acct-a");
  }, 60_000);

  it("opens the browser and signs in to a site through the live view, OTP included", async () => {
    await viewer.getByRole("button", { name: "Open" }).click();
    await viewer.waitForURL(/\/profiles\/acct-a\/live\?hold=/);
    await expect.poll(() => viewer.getByText("Click the picture to control the browser").count(), { timeout: 15_000 }).toBe(1);
    await connectProfile("acct-a");

    await viewer.getByLabel("Address").fill(`${site.url}/login`);
    await viewer.getByLabel("Address").press("Enter");
    await expect.poll(profileUrl).toBe(`${site.url}/login`);
    await expect.poll(async () => (await viewer.getByLabel("Address").inputValue()).endsWith("/login")).toBe(true);

    await clickInLive("#username");
    await viewer.keyboard.type("demo");
    await clickInLive("#password");
    await viewer.keyboard.type("demo123");
    await viewer.keyboard.press("Enter");
    await expect.poll(profileUrl).toBe(`${site.url}/otp`);
    await clickInLive("#code");
    await viewer.keyboard.type("123456");
    await clickInLive("button");
    await expect.poll(profileUrl).toBe(`${site.url}/dashboard`);
  }, 60_000);

  it("shows a pending destination without replacing text being edited", async () => {
    const address = viewer.getByLabel("Address");
    const shownUrl = profileUrl();
    const targetUrl = `${site.url}/login?while-loading=1`;
    site.scenario({ latencyMs: 3000 });
    try {
      await address.fill(targetUrl);
      await address.press("Enter");
      await expect
        .poll(() => viewer.locator(".omnibox-shown").getAttribute("title"))
        .toBe(`Currently showing ${shownUrl} — loading ${targetUrl}`);
      await expect.poll(() => viewer.locator(".omnibox").getAttribute("aria-busy")).toBe("true");
      await expect.poll(() => viewer.locator(".omnibox-badge.loading .spinner").count()).toBe(1);
      await expect.poll(() => viewer.locator(".omnibox-badge.secure").count()).toBe(0);

      await address.focus();
      await expect.poll(() => address.inputValue()).toBe(targetUrl);
      await address.fill("keep this draft");
      await expect.poll(profileUrl).toBe(targetUrl);
      await expect.poll(() => address.inputValue()).toBe("keep this draft");
      await address.press("Escape");
      await expect.poll(() => address.inputValue()).toBe(targetUrl);
    } finally {
      site.scenario({ latencyMs: 0 });
    }

    await address.fill(`${site.url}/dashboard`);
    await address.press("Enter");
    await expect.poll(profileUrl).toBe(`${site.url}/dashboard`);
  }, 30_000);

  it("stops a slow load and keeps showing the page that was already open", async () => {
    const address = viewer.getByLabel("Address");
    // The page the test before opened may still be loading; the address shown must be that of a page at rest.
    await expect.poll(() => viewer.locator(".load-bar").count()).toBe(0);
    await expect.poll(() => viewer.locator(".omnibox-badge.loading").count()).toBe(0);
    const oldUrl = profileUrl();
    const oldShownAddress = await viewer.locator(".omnibox-shown").textContent();
    expect(oldShownAddress).not.toMatch(/^Loading/);
    const targetUrl = `${site.url}/login?stop-loading=1`;
    const latencyMs = 3000;
    site.scenario({ latencyMs });
    try {
      await address.fill(targetUrl);
      await address.press("Enter");
      await expect.poll(() => viewer.locator(".omnibox-badge.loading .spinner").count()).toBe(1);
      await expect.poll(() => viewer.locator(".load-bar").count()).toBe(1);

      await viewer.getByRole("button", { name: "Stop loading" }).click();
      await expect.poll(() => address.inputValue()).toBe(oldUrl);
      await expect.poll(() => viewer.locator(".omnibox-shown").textContent()).toBe(oldShownAddress);
      await expect.poll(() => viewer.locator(".omnibox-badge.loading .spinner").count()).toBe(0);
      await expect.poll(() => viewer.locator(".load-bar").count()).toBe(0);
      await expect.poll(() => viewer.getByRole("button", { name: "Reload" }).count()).toBe(1);

      await new Promise((resolve) => setTimeout(resolve, latencyMs + 250));
      await expect.poll(profileUrl).toBe(oldUrl);
      await expect.poll(() => address.inputValue()).toBe(oldUrl);
      await expect.poll(() => viewer.locator(".omnibox-shown").textContent()).toBe(oldShownAddress);
    } finally {
      site.scenario({ latencyMs: 0 });
    }
  }, 30_000);

  it("answers the page's dialogs, file picker and native select, and follows a new tab", async () => {
    // The address bar shows the page the last test ended on (it may arrive late); typing before then would mix the two.
    await expect.poll(async () => (await viewer.getByLabel("Address").inputValue()).endsWith("/dashboard")).toBe(true);
    await viewer.getByLabel("Address").fill(`${site.url}/dialogs`);
    await viewer.getByLabel("Address").press("Enter");
    await expect.poll(profileUrl).toBe(`${site.url}/dialogs`);
    await profile?.page().waitForLoadState("load");
    await expect.poll(() => profile?.page().locator("h1").textContent()).toBe("Dialogs");

    await clickInLive("#alert");
    await viewer.getByRole("dialog", { name: "The page asks" }).getByRole("button", { name: "OK" }).click();
    await clickInLive("#confirm");
    await viewer.getByRole("dialog", { name: "The page asks" }).getByRole("button", { name: "Cancel" }).click();
    await expect.poll(resultText).toBe("cancelled");

    await clickInLive("#file");
    await viewer
      .getByRole("dialog", { name: "The page asks for a file" })
      .locator("input[type=file]")
      .setInputFiles({ name: "diya.png", mimeType: "image/png", buffer: Buffer.from("not really a png") });
    await expect.poll(resultText).toBe("diya.png");

    await clickInLive("#color");
    await viewer.getByRole("dialog", { name: "Choose an option" }).getByRole("button", { name: "Blue" }).click();
    await expect.poll(resultText).toBe("colour: blue");

    await clickInLive("#help");
    await expect.poll(() => viewer.getByRole("tab").count()).toBe(2);
    // The new tab comes to the front, as in a real window.
    await expect.poll(async () => (await viewer.getByLabel("Address").inputValue()).endsWith("/clock")).toBe(true);
    if (process.env.BATON_E2E_SHOTS) await viewer.screenshot({ path: join(process.env.BATON_E2E_SHOTS, "live.png") });
  }, 60_000);

  it("copies the page's selected text, reports no selection, and falls back when clipboard access is refused", async () => {
    if ((await viewer.getByRole("tab").count()) > 1) {
      await viewer
        .getByRole("button", { name: /^Close / })
        .last()
        .click();
      await expect.poll(() => viewer.getByRole("tab").count()).toBe(1);
    }
    await viewer.getByLabel("Address").fill(`${site.url}/dialogs`);
    await viewer.getByLabel("Address").press("Enter");
    await expect.poll(profileUrl).toBe(`${site.url}/dialogs`);
    await viewer.context().grantPermissions(["clipboard-read", "clipboard-write"], { origin: server.url });

    await selectDialogsHeading();
    await expect.poll(() => profile?.page().evaluate(() => window.getSelection()?.toString() ?? "")).toBe("Dialogs");
    await viewer.getByRole("button", { name: "Copy selected text from page" }).click();
    await expect
      .poll(
        async () =>
          (await viewer.getByText("Copied to your clipboard").count()) +
          (await viewer.getByRole("dialog", { name: "Copy text from the page" }).count()),
      )
      .toBe(1);
    if ((await viewer.getByRole("dialog", { name: "Copy text from the page" }).count()) === 1) {
      await viewer.getByRole("button", { name: "Copy", exact: true }).click();
    }
    await expect.poll(() => viewer.getByText("Copied to your clipboard").count()).toBe(1);
    await expect.poll(() => viewer.evaluate(() => navigator.clipboard.readText())).toBe("Dialogs");
    const screenshots = process.env.BATON_SCREENSHOTS;
    if (screenshots) {
      await mkdir(screenshots, { recursive: true });
      await viewer.screenshot({ path: join(screenshots, "copy-toast-desktop.png") });
      await viewer.setViewportSize({ width: 390, height: 844 });
      // A window this narrow has the phone layout, which covers the app's own navigation.
      await viewer.getByRole("button", { name: "Browser actions" }).waitFor();
      await viewer.screenshot({ path: join(screenshots, "copy-toast-phone.png"), animations: "disabled" });
      await viewer.setViewportSize({ width: 1400, height: 1000 });
    }

    await profile?.page().evaluate(() => window.getSelection()?.removeAllRanges());
    await viewer.getByRole("button", { name: "Copy selected text from page" }).click();
    await expect.poll(() => viewer.getByText("Nothing selected on the page").count()).toBe(1);

    await profile?.page().evaluate(() => {
      const heading = document.querySelector("h1");
      if (!heading) throw new Error("no heading");
      const range = document.createRange();
      range.selectNodeContents(heading);
      const selection = window.getSelection();
      selection?.removeAllRanges();
      selection?.addRange(range);
    });
    await viewer.evaluate(() => {
      Object.defineProperty(navigator.clipboard, "writeText", {
        configurable: true,
        value: async () => {
          throw new Error("clipboard refused");
        },
      });
      Object.defineProperty(document, "execCommand", {
        configurable: true,
        value: () => false,
      });
    });
    await viewer.getByRole("button", { name: "Copy selected text from page" }).click();
    await expect.poll(() => viewer.getByRole("dialog", { name: "Copy text from the page" }).count()).toBe(1);
    await expect.poll(() => viewer.getByLabel("Selected text from the page").inputValue()).toBe("Dialogs");
    if (screenshots) await viewer.screenshot({ path: join(screenshots, "copy-dialog-desktop.png") });
    if (screenshots) {
      await viewer.setViewportSize({ width: 390, height: 844 });
      // A window this narrow has the phone layout, which covers the app's own navigation.
      await viewer.getByRole("button", { name: "Browser actions" }).waitFor();
      await viewer.screenshot({ path: join(screenshots, "copy-dialog-phone.png"), animations: "disabled" });
    }
    await viewer.getByRole("button", { name: "Close", exact: true }).click();
    await viewer.setViewportSize({ width: 1400, height: 1000 });
    await viewer.evaluate(() => {
      Reflect.deleteProperty(navigator.clipboard, "writeText");
      Reflect.deleteProperty(document, "execCommand");
    });
  }, 60_000);

  it("reads only the focused, safe selection and caps text in the browser", async () => {
    await viewer.getByLabel("Address").fill(`${site.url}/live-selection`);
    await viewer.getByLabel("Address").press("Enter");
    await expect.poll(profileUrl).toBe(`${site.url}/live-selection`);
    await viewer.context().grantPermissions(["clipboard-read", "clipboard-write"], { origin: server.url });
    const copyButton = viewer.getByRole("button", { name: "Copy selected text from page" });
    const toast = viewer.locator(".copy-toast");
    const clipboard = () => viewer.evaluate(() => navigator.clipboard.readText());
    const copyAndCheck = async (text: string) => {
      await copyButton.click();
      await expect.poll(clipboard).toBe(text);
      await expect.poll(() => toast.textContent()).toContain("Copied to your clipboard");
    };
    const copyAndCheckEmpty = async () => {
      const before = await clipboard();
      await copyButton.click();
      await expect.poll(() => toast.textContent()).toBe("Nothing selected on the page");
      expect(await viewer.getByRole("alert").count()).toBe(0);
      expect(await clipboard()).toBe(before);
    };
    const selectInputText = (element: Element) => {
      const input = element as HTMLInputElement;
      input.focus();
      input.setSelectionRange(0, input.value.length);
    };
    const page = profile?.page();
    if (!page) throw new Error("no profile page");
    const existingError = viewer.getByRole("alert");
    if (await existingError.count()) await existingError.getByRole("button", { name: "OK" }).click();
    await expect.poll(() => existingError.count()).toBe(0);
    await expect.poll(() => toast.count()).toBe(0);

    await page.locator("#text-input").evaluate((element) => {
      const input = element as HTMLInputElement;
      input.focus();
      input.setSelectionRange(0, input.value.length);
    });
    await copyAndCheck("input selection");

    await page.locator("#text-area").evaluate((element) => {
      const area = element as HTMLTextAreaElement;
      area.focus();
      area.setSelectionRange(0, area.value.length);
    });
    await copyAndCheck("textarea selection");

    await page.locator("#same-origin").evaluate((frame) => frame.focus());
    await page.frameLocator("#same-origin").locator("#frame-selection").evaluate(selectInputText);
    await copyAndCheck("same-origin frame selection");

    await page.evaluate(() => {
      const heading = document.querySelector("#selection-heading");
      const password = document.querySelector("#password") as HTMLInputElement | null;
      if (!heading || !password) throw new Error("missing selection fixture");
      const range = document.createRange();
      range.selectNodeContents(heading);
      const selection = document.getSelection();
      selection?.removeAllRanges();
      selection?.addRange(range);
      password.focus();
      password.setSelectionRange(0, password.value.length);
      if (password.selectionStart !== 0 || password.selectionEnd !== password.value.length)
        throw new Error("page password text was not selected");
    });
    await copyAndCheckEmpty();
    await page.locator("#text-input").evaluate((element) => {
      const input = element as HTMLInputElement;
      input.focus();
      input.setSelectionRange(0, input.value.length);
    });
    await copyAndCheck("input selection");

    await page.evaluate(() => {
      const outer = document.querySelector("#selection-heading");
      const frame = document.querySelector("#same-origin") as HTMLIFrameElement | null;
      const password = frame?.contentDocument?.querySelector("#frame-password") as HTMLInputElement | null;
      if (!outer || !frame || !password) throw new Error("missing frame password fixture");
      const range = document.createRange();
      range.selectNodeContents(outer);
      const selection = document.getSelection();
      selection?.removeAllRanges();
      selection?.addRange(range);
      frame.focus();
      password.focus();
      password.setSelectionRange(0, password.value.length);
      if (password.selectionStart !== 0 || password.selectionEnd !== password.value.length)
        throw new Error("frame password text was not selected");
    });
    await copyAndCheckEmpty();
    await page.frameLocator("#same-origin").locator("#frame-selection").evaluate(selectInputText);
    await copyAndCheck("same-origin frame selection");

    const crossOrigin = new URL(site.url);
    crossOrigin.hostname = "localhost";
    await page.locator("#cross-origin").evaluate((element, source) => {
      (element as HTMLIFrameElement).src = source as string;
    }, `${crossOrigin.origin}/live-selection-frame`);
    await page.locator("#cross-origin").evaluate((frame) => frame.focus());
    await page.frameLocator("#cross-origin").locator("#frame-selection").waitFor();
    await page
      .frameLocator("#cross-origin")
      .locator("#frame-selection")
      .evaluate((element) => {
        const range = document.createRange();
        range.selectNodeContents(element);
        const selection = document.getSelection();
        selection?.removeAllRanges();
        selection?.addRange(range);
      });
    await copyAndCheckEmpty();

    await page.locator("#open-shadow").evaluate((host) => {
      const input = host.shadowRoot?.querySelector("#shadow-input") as HTMLInputElement | null;
      if (!input) throw new Error("missing open shadow input");
      input.focus();
      input.setSelectionRange(0, input.value.length);
    });
    await copyAndCheck("open shadow selection");

    await page.evaluate(() => {
      const outer = document.querySelector("#selection-heading");
      const host = document.querySelector("#open-shadow");
      const password = host?.shadowRoot?.querySelector("#shadow-password") as HTMLInputElement | null;
      if (!outer || !password) throw new Error("missing open shadow password fixture");
      const range = document.createRange();
      range.selectNodeContents(outer);
      const selection = document.getSelection();
      selection?.removeAllRanges();
      selection?.addRange(range);
      password.focus();
      password.setSelectionRange(0, password.value.length);
      if (password.selectionStart !== 0 || password.selectionEnd !== password.value.length)
        throw new Error("open shadow password text was not selected");
    });
    await copyAndCheckEmpty();
    await page.locator("#open-shadow").evaluate((host) => {
      const input = host.shadowRoot?.querySelector("#shadow-input") as HTMLInputElement | null;
      if (!input) throw new Error("missing open shadow input");
      input.focus();
      input.setSelectionRange(0, input.value.length);
    });
    await copyAndCheck("open shadow selection");

    await page.evaluate(() => {
      const heading = document.querySelector("#selection-heading");
      if (!heading) throw new Error("missing selection heading");
      const range = document.createRange();
      range.selectNodeContents(heading);
      const selection = document.getSelection();
      selection?.removeAllRanges();
      selection?.addRange(range);
      const focusClosedPassword = (window as Window & { focusClosedPassword?: () => void }).focusClosedPassword;
      if (!focusClosedPassword) throw new Error("missing closed shadow password fixture");
      focusClosedPassword();
      if (document.activeElement?.id !== "closed-shadow" || document.activeElement.shadowRoot !== null)
        throw new Error("the closed shadow password field was not focused");
    });
    await copyAndCheckEmpty();
    await page.locator("#text-input").evaluate((element) => {
      const input = element as HTMLInputElement;
      input.focus();
      input.setSelectionRange(0, input.value.length);
    });
    await copyAndCheck("input selection");

    await page.evaluate(() => {
      const heading = document.querySelector("#selection-heading");
      if (!heading) throw new Error("missing selection heading");
      const range = document.createRange();
      range.selectNodeContents(heading);
      const selection = document.getSelection();
      selection?.removeAllRanges();
      selection?.addRange(range);
      const focusGenericClosedPassword = (window as Window & { focusGenericClosedPassword?: () => void }).focusGenericClosedPassword;
      if (!focusGenericClosedPassword) throw new Error("missing generic closed shadow password fixture");
      focusGenericClosedPassword();
      if (document.activeElement?.id !== "generic-closed-shadow" || document.activeElement.shadowRoot !== null)
        throw new Error("the generic closed shadow password field was not focused");
    });
    await copyAndCheckEmpty();

    await page.locator("#long-selection").evaluate((element) => {
      document.activeElement instanceof HTMLElement && document.activeElement.blur();
      element.textContent = "x".repeat(100_123);
      const range = document.createRange();
      range.selectNodeContents(element);
      const selection = document.getSelection();
      selection?.removeAllRanges();
      selection?.addRange(range);
    });
    await copyAndCheck("x".repeat(100_000));
    await expect.poll(() => viewer.getByText(/shortened to 100,000 characters/).count()).toBe(1);

    await page.evaluate(() => {
      const heading = document.querySelector("#selection-heading");
      if (!heading) throw new Error("missing selection heading");
      const range = document.createRange();
      range.selectNodeContents(heading);
      const selection = document.getSelection();
      selection?.removeAllRanges();
      selection?.addRange(range);
      document.activeElement instanceof HTMLElement && document.activeElement.blur();
      Object.defineProperty(Document.prototype, "getSelection", {
        configurable: true,
        value: () => {
          while (true) {}
        },
      });
      Object.defineProperty(document, "activeElement", { configurable: true, get: () => document.body });
      Object.defineProperty(HTMLInputElement.prototype, "type", { configurable: true, get: () => "text" });
      Object.defineProperty(HTMLInputElement.prototype, "value", { configurable: true, get: () => "spoofed" });
      Object.defineProperty(document, "querySelectorAll", { configurable: true, value: () => [] });
      Object.defineProperty(Selection.prototype, "toString", { configurable: true, value: () => "spoofed" });
      Object.defineProperty(String.prototype, "slice", { configurable: true, value: () => "spoofed" });
    });
    await copyAndCheck("Selection fixture");
  }, 90_000);

  it("tracks same-name downloads and saves the original bytes after the live view reloads", async () => {
    const shots = join(tmpdir(), `baton-live-downloads-${process.pid}`);
    await mkdir(shots, { recursive: true });
    await viewer.setViewportSize({ width: 1400, height: 1000 });
    await viewer.getByLabel("Address").fill(`${site.url}/download`);
    await viewer.getByLabel("Address").press("Enter");

    const downloadPage = () =>
      profile?.browser
        .contexts()[0]
        ?.pages()
        .find((p) => p.url().startsWith(`${site.url}/download`));
    await expect.poll(() => downloadPage()?.url() ?? "").toBe(`${site.url}/download`);
    const liveUrl = viewer.url();
    await viewer.reload();
    await viewer.waitForURL(liveUrl);
    const downloadTab = viewer.getByRole("tab").filter({ hasText: "Download" });
    await expect.poll(() => downloadTab.count()).toBe(1);
    await downloadTab.click();
    await expect.poll(() => viewer.getByLabel("Address").inputValue()).toBe(`${site.url}/download`);
    await clickInLive("#first", downloadPage());
    await expect.poll(() => viewer.locator(".download-toast").textContent()).toContain("report.txt");
    await viewer.screenshot({ path: join(shots, "toast-desktop.png") });
    await viewer.setViewportSize({ width: 390, height: 844 });
    // A window this narrow has the phone layout.
    await viewer.getByRole("button", { name: "Browser actions" }).waitFor();
    await expect.poll(() => viewer.locator(".download-toast").textContent()).toContain("report.txt");
    await viewer.waitForTimeout(250);
    await viewer.screenshot({ path: join(shots, "toast-phone.png") });

    await viewer.goto(`${server.url}/profiles/acct-a`);
    await viewer.waitForURL(/\/profiles\/acct-a$/);
    const secondPage = downloadPage();
    if (!secondPage) throw new Error("the profile browser has no download page");
    await secondPage.locator("#second").click();

    await viewer.setViewportSize({ width: 1400, height: 1000 });
    await viewer.goto(liveUrl);
    await viewer.waitForURL(liveUrl);
    await expect.poll(() => viewer.locator(".downloads-btn").getAttribute("aria-label")).toBe("Downloads, 2 files");
    await viewer.getByRole("button", { name: /Downloads/ }).click();
    const rows = viewer.locator(".download-row");
    await expect.poll(() => rows.count()).toBe(2);
    await viewer.screenshot({ path: join(shots, "panel-desktop.png") });
    await viewer.getByRole("button", { name: "Close downloads" }).click();
    await viewer.setViewportSize({ width: 390, height: 844 });
    await viewer.getByRole("button", { name: "Browser actions" }).click();
    await viewer.getByRole("menuitem", { name: "Downloads (2)" }).click();
    await expect.poll(() => rows.count()).toBe(2);
    await viewer.screenshot({ path: join(shots, "panel-phone.png") });
    await viewer.setViewportSize({ width: 1400, height: 1000 });
    await viewer.reload();
    await viewer.waitForURL(liveUrl);
    await expect.poll(() => viewer.locator(".downloads-btn").getAttribute("aria-label")).toBe("Downloads, 2 files");
    await viewer.getByRole("button", { name: /Downloads/ }).click();
    await expect.poll(() => rows.count()).toBe(2);

    const downloadsDir = join(home, "downloads", (await readdir(join(home, "downloads")))[0] ?? "");
    const rowsInfo = await rows.evaluateAll((elements) =>
      elements.map((row) => {
        const link = row.querySelector<HTMLAnchorElement>("a[download]");
        if (!link) throw new Error("completed download has no Save link");
        return { href: new URL(link.href).pathname.split("/").at(-1) ?? "", filename: link.download };
      }),
    );
    expect(rowsInfo.map((row) => row.filename)).toEqual(["report.txt", "report.txt"]);
    for (const [index, item] of rowsInfo.entries()) {
      const expected = index === 0 ? Buffer.from("report second") : Buffer.from("report first");
      const source = await readFile(join(downloadsDir, item.href));
      const [saved] = await Promise.all([
        viewer.waitForEvent("download"),
        rows
          .nth(index)
          .getByRole("link", { name: /Save report.txt/ })
          .click(),
      ]);
      const output = join(shots, `saved-${index}.txt`);
      await saved.saveAs(output);
      expect(await readFile(output)).toEqual(source);
      expect(source).toEqual(expected);
    }

    console.info(
      `Screenshots: ${["panel-desktop.png", "toast-desktop.png", "panel-phone.png", "toast-phone.png"].map((name) => join(shots, name)).join(", ")}`,
    );
  }, 60_000);

  it("closes the browser and keeps the sign-in for next time", async () => {
    await viewer.getByRole("button", { name: "Close browser" }).click();
    await viewer.waitForURL(/\/profiles\/acct-a$/);
    await viewer.getByRole("button", { name: "Open browser" }).click();
    await viewer.waitForURL(/\/live\?hold=/);
    await expect.poll(() => viewer.getByText("Click the picture to control the browser").count(), { timeout: 15_000 }).toBe(1);
    await connectProfile("acct-a");
    await viewer.getByLabel("Address").fill(`${site.url}/dashboard`);
    await viewer.getByLabel("Address").press("Enter");
    await expect.poll(profileUrl).toBe(`${site.url}/dashboard`);
  }, 60_000);

  it("starts a run from the web UI and shows where it stopped, with its screenshot", async () => {
    await api.call("automations.add", { body: { path: resolve("examples/upload-listing/upload-listing.ts") } });
    await fetch(`${site.url}/__scenario`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ otp: true, variant: "b" }),
    });
    await viewer.goto(`${server.url}/automations`);
    await expect
      .poll(() => viewer.getByRole("region", { name: "Automation upload-listing" }).textContent())
      .toMatch(/open.*details.*photo.*once.*check/s);
    await viewer.getByRole("button", { name: "Start a run" }).click();
    const input = { site: site.url, listings: [{ title: "Brass lamp", price: 450, category: "Home > Decor" }] };
    await viewer.getByLabel("Input (JSON)").fill(JSON.stringify(input));
    await viewer.getByRole("button", { name: "Start", exact: true }).click();
    await viewer.waitForURL(/\/runs\/r_/);
    await expect.poll(() => viewer.locator(".pill").first().textContent(), { timeout: 30_000 }).toBe("needs takeover");
    await expect.poll(() => viewer.getByRole("status").first().textContent()).toMatch(/details failed/);
    await expect
      .poll(() => viewer.getByRole("img", { name: "Screenshot failed-details.png" }).evaluate((img: HTMLImageElement) => img.naturalWidth))
      .toBeGreaterThan(100);
    await expect.poll(() => viewer.getByRole("log", { name: "Run log" }).textContent()).toMatch(/filling Brass lamp/);
    if (process.env.BATON_E2E_SHOTS) await viewer.screenshot({ path: join(process.env.BATON_E2E_SHOTS, "run.png"), fullPage: true });
    const runUrl = viewer.url();

    // In the live view, a waiting run's tab is watch-only until you take control of the run.
    await viewer.getByRole("link", { name: "View browser" }).click();
    const bar = viewer.getByRole("status", { name: "Who is in control" });
    await expect.poll(() => bar.textContent(), { timeout: 15_000 }).toMatch(/waits for someone.*You're watching/);
    // A second person watching the same browser: the server refuses their input, whatever their page sends.
    const other = await secondViewer();
    await expect.poll(() => other.lastControl()).toMatchObject({ you: false, by: { kind: "nobody" } });
    await connectProfile("acct-a");
    const before = { url: profileUrl(), tabs: profile?.browser.contexts()[0]?.pages().length };
    expect(await other.tryInput()).toEqual(Array(INPUT.length).fill(expect.stringMatching(/waits for someone: take control/)));

    await bar.getByRole("button", { name: "Take control" }).click();
    await expect.poll(() => bar.textContent()).toMatch(/You're in control of run r_/);
    await expect.poll(() => other.lastControl()).toMatchObject({ you: false, by: { kind: "person" } });
    expect(await other.tryInput()).toEqual(Array(INPUT.length).fill(expect.stringMatching(/is in control of this tab; you're watching/)));
    expect({ url: profileUrl(), tabs: profile?.browser.contexts()[0]?.pages().length }).toEqual(before);
    await other.close();
    if (process.env.BATON_E2E_SHOTS) await viewer.screenshot({ path: join(process.env.BATON_E2E_SHOTS, "control.png") });
    await viewer.goto(runUrl);
    await expect.poll(() => viewer.getByRole("region", { name: "Takeover" }).textContent()).toMatch(/You're in control/);
    await viewer.getByRole("button", { name: "Stop", exact: true }).click();
    await expect.poll(() => viewer.locator(".pill").first().textContent()).toBe("stopped");
    await fetch(`${site.url}/__scenario`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ otp: true, variant: "a" }),
    });
  }, 90_000);

  it("asks before opening over the limit, showing the machine's load", async () => {
    await api.call("settings.patch", { body: { set: { maxBrowsers: 1 } } });
    await api.call("profiles.create", { body: { name: "acct-b", group: "team" } });
    await viewer.goto(`${server.url}/profiles/acct-b`);
    await viewer.getByRole("button", { name: "Open browser" }).click();
    const ask = viewer.getByRole("dialog", { name: "All 1 browsers are in use" });
    await expect
      .poll(() => ask.count())
      .toBe(1)
      .catch(async (e: unknown) => {
        if (process.env.BATON_E2E_SHOTS) await viewer.screenshot({ path: join(process.env.BATON_E2E_SHOTS, "over-limit-failed.png") });
        throw e;
      });
    expect(await ask.textContent()).toMatch(/CPU now.*memory used.*load/s);
    if (process.env.BATON_E2E_SHOTS) await viewer.screenshot({ path: join(process.env.BATON_E2E_SHOTS, "over-limit.png") });
    await ask.getByRole("button", { name: "Wait" }).click();
    expect((await api.call("browsers.list")).map((b) => b.profile)).toEqual(["acct-a"]);
  }, 60_000);

  it("changes global settings and hooks on the Settings page", async () => {
    await viewer.goto(`${server.url}/settings`);
    const setting = (key: string) => viewer.locator(`[data-setting="${key}"]`);
    const idleInput = setting("idleCloseMin").getByLabel("Idle browser timeout");
    await idleInput.fill("soon");
    await setting("idleCloseMin").getByRole("button", { name: "Save" }).click();
    await expect.poll(() => setting("idleCloseMin").getByRole("alert").count()).toBe(1);
    await idleInput.fill("12");
    await setting("idleCloseMin").getByRole("button", { name: "Save" }).click();
    await expect.poll(async () => (await api.call("settings.get")).stored.idleCloseMin).toBe(12);
    await expect.poll(() => setting("idleCloseMin").textContent()).toMatch(/set here/);
    await setting("idleCloseMin").getByRole("button", { name: "Reset" }).click();
    await expect.poll(async () => (await api.call("settings.get")).stored.idleCloseMin).toBeUndefined();

    await viewer.getByRole("tab", { name: /Hooks/ }).click();
    const form = viewer.getByRole("form", { name: "Add a hook" });
    await form.getByLabel("run.done").check();
    await form.getByLabel("run.failed").check();
    await form.getByLabel("Command").fill("/usr/local/bin/notify-team");
    await form.getByRole("button", { name: "Add hook" }).click();
    await expect
      .poll(async () => (await api.call("hooks.list")).map((h) => [h.on, h.command]))
      .toEqual([[["run.needs_takeover", "run.done", "run.failed"], "/usr/local/bin/notify-team"]]);
    await form.getByLabel("Hook kind").selectOption("webhook");
    await form.getByLabel("run.done").check();
    await form.getByLabel("Webhook URL").fill("http://127.0.0.1:9/baton");
    await form.getByRole("button", { name: "Add hook" }).click();
    await expect.poll(async () => (await api.call("hooks.list")).length).toBe(2);
    await viewer.getByRole("row").filter({ hasText: "notify-team" }).getByRole("button", { name: "Remove" }).click();
    await expect.poll(async () => (await api.call("hooks.list")).map((h) => h.webhook)).toEqual(["http://127.0.0.1:9/baton"]);
  }, 60_000);

  it("makes an agent token on the Settings page with the remote API off, shows it once and revokes it", async () => {
    await viewer.goto(`${server.url}/settings#devices`);
    await viewer.getByRole("button", { name: "+ New token" }).click();
    // A refusal shows in the dialog and keeps what was typed.
    await viewer.getByLabel("Name").fill("web · agent-1");
    await viewer.getByRole("button", { name: "Create token" }).click();
    await expect.poll(() => viewer.getByRole("alert").allInnerTexts()).toEqual([expect.stringContaining("cannot start with")]);
    // The dialog fits a phone's screen.
    const size = viewer.viewportSize();
    await viewer.setViewportSize({ width: 360, height: 740 });
    const box = await viewer.getByRole("dialog", { name: "New token" }).boundingBox();
    expect((box?.x ?? 0) + (box?.width ?? 999)).toBeLessThanOrEqual(360);
    if (size) await viewer.setViewportSize(size);
    await viewer.getByLabel("Name").fill("agent-1");
    await viewer.getByRole("button", { name: "Create token" }).click();
    const token = await viewer.getByRole("dialog", { name: "Token created" }).locator("code").textContent();
    if (!token) throw new Error("no token in the dialog");
    const agent = localClient(join(home, "baton.sock"), token);
    expect((await agent.call("status")).version).toBeTruthy();
    await expect(agent.call("settings.get")).rejects.toMatchObject({ code: "forbidden" });

    await viewer.getByRole("button", { name: "Done" }).click();
    expect(await viewer.content()).not.toContain(token);
    await viewer
      .getByRole("row", { name: /agent-1/ })
      .getByRole("button", { name: "Revoke" })
      .click();
    await viewer.getByRole("dialog", { name: "Revoke agent-1?" }).getByRole("button", { name: "Revoke" }).click();
    await expect.poll(() => viewer.getByRole("row", { name: /agent-1/ }).count()).toBe(0);
    await expect(agent.call("status")).rejects.toMatchObject({ code: "unauthorized" });
  }, 60_000);

  it("adds, edits and deletes a profile secret without its value ever reaching the page", async () => {
    const value = "profile-secret-value-040b";
    const answers: string[] = [];
    const reading: Promise<void>[] = [];
    const onResponse = (response: Response) => {
      if (!response.url().includes("/api/")) return;
      reading.push(
        response
          .text()
          .then((body) => {
            answers.push(body);
          })
          .catch(() => {}),
      );
    };
    viewer.on("response", onResponse);
    try {
      await viewer.goto(`${server.url}/profiles/acct-a`);
      // With no secrets yet the empty list offers the button a second time, once the list has been read: wait for
      // that, so the page has settled, and use the section's own.
      await viewer.getByText("No secrets yet").waitFor();
      await viewer.locator(".section-head").getByRole("button", { name: "+ Add secret" }).click();
      const add = viewer.getByRole("dialog", { name: "Add secret" });
      await add.getByLabel("Name").fill("login-password");
      await add.getByLabel("Value", { exact: true }).fill(value);

      const size = viewer.viewportSize();
      await viewer.setViewportSize({ width: 360, height: 740 });
      const box = await add.boundingBox();
      expect((box?.x ?? 0) + (box?.width ?? 999)).toBeLessThanOrEqual(360);
      if (size) await viewer.setViewportSize(size);

      await add.getByLabel("Allowed sites (one per line)").fill("https://app.example.com");
      await add.getByRole("button", { name: "Save secret" }).click();
      await expect.poll(() => add.count()).toBe(0);
      const row = viewer.getByRole("row", { name: /login-password/ });
      await expect.poll(() => row.textContent()).toContain("https://app.example.com");
      const listed = await api.call("secrets.list", { query: { profile: "acct-a" } });
      expect(listed).toMatchObject([{ name: "login-password", scope: "profile", inherited: false, sites: ["https://app.example.com"] }]);

      await row.getByRole("button", { name: "Edit" }).click();
      const edit = viewer.getByRole("dialog", { name: "Edit login-password" });
      await edit.getByLabel("New value (optional)").fill("");
      await edit.getByLabel("Allowed sites (one per line)").fill("https://*.example.com");
      await edit.getByRole("button", { name: "Save secret" }).click();
      await expect.poll(() => edit.count()).toBe(0);
      await expect.poll(() => row.textContent()).toContain("https://*.example.com");

      await row.getByRole("button", { name: "Delete" }).click();
      await viewer.getByRole("dialog", { name: "Delete login-password?" }).getByRole("button", { name: "Delete" }).click();
      await expect.poll(() => viewer.getByRole("row", { name: /login-password/ }).count()).toBe(0);
      expect(await api.call("secrets.list", { query: { profile: "acct-a" } })).toEqual([]);
    } finally {
      viewer.off("response", onResponse);
      await Promise.allSettled(reading);
    }
    expect(answers.filter((body) => body.includes(value))).toEqual([]);
  }, 60_000);

  it("shows groups on Profiles, changes a group's settings and deletes an empty group", async () => {
    await api.call("groups.create", { body: { name: "spare" } });
    await viewer.goto(`${server.url}/profiles`);
    const teamCard = viewer.getByRole("region", { name: "Group team" });
    await expect.poll(() => teamCard.textContent()).toMatch(/team\s*2/);
    await teamCard.getByRole("link", { name: "Settings for group team" }).click();
    await viewer.waitForURL(/\/groups\/team$/);
    expect(await viewer.getByRole("button", { name: "Delete group" }).isDisabled()).toBe(true);
    const priority = viewer.locator('[data-setting="defaultPriority"]');
    await priority.getByLabel("Default priority").fill("4");
    await priority.getByRole("button", { name: "Save" }).click();
    await expect.poll(async () => (await api.call("groups.get", { params: { name: "team" } })).settings).toEqual({ defaultPriority: 4 });
    await expect.poll(() => priority.textContent()).toMatch(/group/);
    await priority.getByRole("button", { name: "Reset" }).click();
    await expect.poll(async () => (await api.call("groups.get", { params: { name: "team" } })).settings).toEqual({});

    await viewer.goto(`${server.url}/groups/spare`);
    await viewer.getByRole("button", { name: "Delete group" }).click();
    await viewer.waitForURL(/\/profiles$/);
    expect((await api.call("groups.list")).map((g) => g.name)).toEqual(["team"]);
  }, 60_000);

  /** For what waits for the server or the page: on a busy machine that takes more than the default second. */
  const SLOW = { timeout: 10_000 };
  /** Adding or reloading reads the file in a process of its own: 1 s, many times that on a busy machine. Baton gives it 30 s. */
  const READS_FILE = { timeout: 35_000 };

  it("adds, reloads and removes an automation on the Automations page", async () => {
    await viewer.goto(`${server.url}/automations`);
    const card = viewer.getByRole("region", { name: "Automation upload-listing" });
    await card.getByRole("button", { name: "Remove" }).click();
    await expect.poll(() => viewer.getByText("No automations yet.").count(), SLOW).toBe(1);
    expect(await api.call("automations.list")).toEqual([]);

    await viewer.getByRole("button", { name: "Add automation" }).click();
    const dialog = viewer.getByRole("dialog", { name: "Add automation" });
    await dialog.getByLabel("File path on the server").fill("/no/such/automation.ts");
    await dialog.getByRole("button", { name: "Add" }).click();
    await expect.poll(() => dialog.getByRole("alert").textContent(), SLOW).toMatch(/no file/);
    await dialog.getByLabel("File path on the server").fill(resolve("examples/upload-listing/upload-listing.ts"));
    // The dialog closes before the list is read again. The list is held back here, so that gap is there every time.
    let readList = () => {};
    const held = new Promise<void>((r) => {
      readList = r;
    });
    const list = `${server.url}/api/automations`;
    await viewer.route(list, async (route) => {
      if (route.request().method() === "GET") await held;
      await route.continue();
    });
    try {
      await dialog.getByRole("button", { name: "Add" }).click();
      // Refused: the dialog stays, with baton's own error. `allTextContents` answers also once the dialog is gone;
      // `textContent` would wait for it to come back, and the poll would report what it read before.
      await expect.poll(async () => (await dialog.allTextContents()).join(""), READS_FILE).toBe("");
    } finally {
      readList();
      await viewer.unrouteAll({ behavior: "wait" });
    }
    await expect.poll(() => card.textContent(), SLOW).toMatch(/open.*details.*photo.*once.*check/s);

    const loadedAt = (await api.call("automations.list"))[0]?.loadedAt;
    await new Promise((r) => setTimeout(r, 1100));
    await card.getByRole("button", { name: "Reload" }).click();
    await expect.poll(async () => (await api.call("automations.list"))[0]?.loadedAt, READS_FILE).not.toBe(loadedAt);
    expect(await card.getByRole("alert").count()).toBe(0);
  }, 120_000);

  it("counts down in the live view once a waiting run's problem is solved, and lets the person keep control", async () => {
    // The test before removes it and adds it again: don't depend on that having worked.
    if (!(await api.call("automations.list")).some((a) => a.name === "upload-listing"))
      await api.call("automations.add", { body: { path: resolve("examples/upload-listing/upload-listing.ts") } });
    await fetch(`${site.url}/__scenario`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ captcha: true }),
    });
    const input = { site: site.url, listings: [{ title: "Cane chair", price: 900, category: "Home > Decor" }] };
    const { id } = await api.call("runs.start", { body: { automation: "upload-listing", profile: "acct-a", input, pace: "brisk" } });
    await expect.poll(async () => (await api.call("runs.get", { params: { id } })).status, { timeout: 30_000 }).toBe("needs_takeover");
    await fetch(`${site.url}/__scenario`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ captcha: false }),
    });

    await viewer.goto(`${server.url}/runs/${id}`);
    await expect.poll(() => viewer.getByRole("status").first().textContent()).toMatch(/verify you're human/);
    await expect.poll(() => viewer.getByRole("region", { name: "What's wrong" }).textContent()).toMatch(/Resumes by itself once solved/);
    await viewer.getByRole("link", { name: "View browser" }).click();
    const bar = viewer.getByRole("status", { name: "Who is in control" });
    await bar.getByRole("button", { name: "Take control" }).click();
    await expect.poll(() => bar.textContent()).toMatch(/You're in control of run r_/);
    await connectProfile("acct-a");
    const tab = profile?.browser
      .contexts()[0]
      ?.pages()
      .find((p) => p.url().includes("/listings/new"));
    if (!tab) throw new Error("no run tab");
    await expect.poll(async () => (await viewer.getByLabel("Address").inputValue()).endsWith("/listings/new")).toBe(true);
    await clickInLive("#captcha button", tab);
    await expect.poll(() => bar.textContent(), { timeout: 10_000 }).toMatch(/Solved\..*resumes by itself in \d s/);
    if (process.env.BATON_E2E_SHOTS) await viewer.screenshot({ path: join(process.env.BATON_E2E_SHOTS, "solved.png") });
    await bar.getByRole("button", { name: "Keep control" }).click();
    await expect.poll(() => bar.textContent()).toMatch(/You're in control of run r_/);
    await new Promise((r) => setTimeout(r, 6_000));
    expect(await api.call("runs.get", { params: { id } })).toMatchObject({ status: "needs_takeover", solveCheck: { state: "paused" } });
    await api.call("runs.stop", { params: { id } });
  }, 90_000);
});
