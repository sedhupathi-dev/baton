/**
 * Taking a run over from a phone, end to end with a real server and Chrome: touch only, at two phone sizes. The link
 * is opened, the picture zoomed, a field tapped, a one-time code typed, the page scrolled and the run resumed.
 * Skipped when Chrome or Xvfb is missing. An emulated phone has no on-screen keyboard.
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
import { type Browser, type CDPSession, chromium, type Page } from "playwright-core";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { missingPrerequisite, stopWatchdog, testDisplay } from "./helpers.ts";

const keys = await vi.hoisted(async () => (await import("@baton/server/testing")).testLicenceKeys());
vi.mock("../../packages/server/src/licence/public-keys.ts", () => ({ LICENCE_PUBLIC_KEYS: keys.publicKeys }));
vi.setConfig({ expect: { poll: { timeout: 30_000 } } });

const missing = missingPrerequisite();
if (missing) console.warn(`skipping the end-to-end tests: ${missing}`);

const SHOTS = process.env.BATON_SHOTS;
type Size = { width: number; height: number };
type Point = { x: number; y: number };

describe.skipIf(missing !== null)("takeover from a phone, with real Chrome", { timeout: 180_000 }, () => {
  let home: string;
  let site: FixtureSite;
  let server: RunningServer;
  let api: Client;
  let chrome: Browser;
  let screen: Awaited<ReturnType<typeof testDisplay>>;

  beforeAll(async () => {
    home = await mkdtemp(join(tmpdir(), "baton-phone-e2e-"));
    screen = await testDisplay();
    site = await startFixtureSite();
    await runInit({ home, host: "127.0.0.1", port: 4700, password: "a long password" });
    server = await startServer({ home, host: "127.0.0.1", port: 0, sweepIntervalMs: 60 * 60 * 1000, display: screen.display });
    api = localClient(join(home, "baton.sock"));
    await api.call("licence.set", { body: { key: keys.licence() } });
    await api.call("groups.create", { body: { name: "team" } });
    await api.call("profiles.create", { body: { name: "acct-a", group: "team" } });
    await api.call("settings.patch", { body: { set: { linksWithoutSignIn: true } } });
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

  // A test that failed must not leave its run holding the profile.
  afterEach(async () => {
    for (const r of (await api.call("runs.list")).runs) {
      if (["queued", "running", "needs_takeover"].includes(r.status)) await api.call("runs.stop", { params: { id: r.id } }).catch(() => {});
    }
  });

  /** The screen as it is on the phone, light and dark. */
  async function shots(page: Page, name: string) {
    if (!SHOTS) return;
    for (const scheme of ["light", "dark"] as const) {
      await page.emulateMedia({ colorScheme: scheme });
      await page.waitForTimeout(400);
      await page.screenshot({ path: join(SHOTS, `phone-${name}-${scheme}.png`) });
    }
    await page.emulateMedia({ colorScheme: "light" });
  }

  const get = (id: string) => api.call("runs.get", { params: { id } });

  /** A waiting run on the code page, taken over from a phone by its link; and the page in its browser, to look at. */
  async function takeOver(viewport: Size) {
    const run = await api.call("runs.manual", { body: { profile: "acct-a", url: `${site.url}/code-boxes` } });
    await expect.poll(async () => (await get(run.id)).status).toBe("needs_takeover");
    const { url } = await api.call("runs.link", { params: { id: run.id } });
    const context = await chrome.newContext({ viewport, hasTouch: true, isMobile: true, deviceScaleFactor: 2 });
    const phone = await context.newPage();
    phone.setDefaultTimeout(30_000);
    await phone.goto(url);
    await phone.getByRole("button", { name: "Take over", exact: true }).tap();
    await phone.getByRole("button", { name: "Finish" }).waitFor();
    const open = (await api.call("browsers.list")).find((b) => b.profile === "acct-a");
    const profile = await chromium.connectOverCDP(`http://127.0.0.1:${open?.port}`);
    const remote = profile
      .contexts()[0]
      ?.pages()
      .find((p) => p.url().endsWith("/code-boxes"));
    if (!remote) throw new Error("the run's tab wasn't found");
    // The picture has arrived once the canvas has the page's shape.
    const wide = await remote.evaluate(() => window.innerWidth);
    await expect.poll(() => phone.getByTestId("live-canvas").evaluate((c: HTMLCanvasElement) => c.width)).toBe(wide);
    const touch = await context.newCDPSession(phone);
    return { id: run.id, phone, context, profile, remote, touch };
  }

  const fingers = (touch: CDPSession, type: "touchStart" | "touchMove" | "touchEnd" | "touchCancel", points: Point[]) =>
    touch.send("Input.dispatchTouchEvent", { type, touchPoints: points.map((p, id) => ({ ...p, id })) });

  async function drag(touch: CDPSession, from: Point, to: Point) {
    await fingers(touch, "touchStart", [from]);
    for (let i = 1; i <= 8; i++) {
      await fingers(touch, "touchMove", [{ x: from.x + ((to.x - from.x) * i) / 8, y: from.y + ((to.y - from.y) * i) / 8 }]);
    }
    // Held still before lifting, so that nothing carries on by itself.
    await new Promise((r) => setTimeout(r, 150));
    await fingers(touch, "touchMove", [to]);
    await fingers(touch, "touchEnd", []);
  }

  async function spread(touch: CDPSession, middle: Point, from: number, to: number) {
    const pair = (gap: number) => [
      { x: middle.x - gap / 2, y: middle.y },
      { x: middle.x + gap / 2, y: middle.y },
    ];
    await fingers(touch, "touchStart", pair(from));
    for (let i = 1; i <= 8; i++) await fingers(touch, "touchMove", pair(from + ((to - from) * i) / 8));
    await fingers(touch, "touchEnd", []);
  }

  /** Where an element of the remote page is on the phone's screen now, zoomed or not. */
  async function onPhone(phone: Page, remote: Page, selector: string): Promise<Point> {
    const box = await remote.locator(selector).boundingBox();
    const size = await remote.evaluate(() => ({ width: window.innerWidth, height: window.innerHeight }));
    const shown = await phone.getByTestId("live-canvas").boundingBox();
    if (!box || !shown) throw new Error(`${selector} isn't shown`);
    return {
      x: shown.x + ((box.x + box.width / 2) / size.width) * shown.width,
      y: shown.y + ((box.y + box.height / 2) / size.height) * shown.height,
    };
  }

  const typed = (remote: Page) =>
    remote.evaluate(() => [...document.querySelectorAll<HTMLInputElement>("main input")].map((i) => i.value).join(""));

  /** Every control that can be seen is big enough for a finger. */
  const smallTargets = (phone: Page) =>
    phone.evaluate(() =>
      [...document.querySelectorAll<HTMLElement>(".live.phone button, .live.phone input")]
        .filter((e) => e.offsetParent !== null && !e.closest(".omnibox"))
        .map((e) => ({ name: e.getAttribute("aria-label") ?? e.textContent, box: e.getBoundingClientRect() }))
        .filter(({ box }) => box.width > 0 && (box.width < 44 || box.height < 44))
        .map(({ name, box }) => `${name} ${Math.round(box.width)}x${Math.round(box.height)}`),
    );

  for (const viewport of [
    { width: 390, height: 844 },
    { width: 360, height: 740 },
  ]) {
    it(`zooms, types a one-time code, scrolls and finishes the run at ${viewport.width} wide`, async () => {
      const { id, phone, context, profile, remote, touch } = await takeOver(viewport);
      const size = `${viewport.width}`;
      const canvas = phone.getByTestId("live-canvas");
      await shots(phone, `${size}-1-in-control`);
      expect(await smallTargets(phone)).toEqual([]);
      // Nothing is wider than the phone.
      expect(await phone.evaluate(() => document.documentElement.scrollWidth)).toBe(viewport.width);

      // Zoom in with two fingers around the first box, then by button back and forth.
      const first = await onPhone(phone, remote, '[aria-label="Digit 1"]');
      const narrow = await canvas.boundingBox();
      await spread(touch, { x: first.x + 40, y: first.y }, 40, 100);
      await phone.getByRole("button", { name: "Drag pans zoomed view" }).waitFor();
      const wide = await canvas.boundingBox();
      expect(wide?.width ?? 0).toBeGreaterThan((narrow?.width ?? 0) * 2);
      await shots(phone, `${size}-2-zoomed`);

      // A drag on a zoomed picture moves the picture, not the page.
      const stage = { x: viewport.width / 2, y: (await onPhone(phone, remote, '[aria-label="Digit 1"]')).y };
      await drag(touch, stage, { x: stage.x + 30, y: stage.y });
      await expect.poll(async () => (await canvas.boundingBox())?.x).not.toBe(wide?.x);
      expect(await remote.evaluate(() => window.scrollY)).toBe(0);

      // A tap lands where it was aimed, zoomed and moved.
      const box = await onPhone(phone, remote, '[aria-label="Digit 1"]');
      await phone.touchscreen.tap(box.x, box.y);
      await expect.poll(() => remote.evaluate(() => document.activeElement?.getAttribute("aria-label"))).toBe("Digit 1");

      // The code, one box per digit.
      await phone.getByRole("button", { name: "Open keyboard" }).tap();
      const field = phone.getByRole("textbox", { name: "Text to type into the page" });
      await expect.poll(() => field.evaluate((e) => e === document.activeElement)).toBe(true);
      expect(await field.getAttribute("autocomplete")).toBe("one-time-code");
      await field.fill("123456");
      await shots(phone, `${size}-3-typing`);
      expect(await smallTargets(phone)).toEqual([]);
      await phone.getByRole("button", { name: "Send text to page" }).tap();
      await expect.poll(() => typed(remote)).toBe("123456");
      await expect.poll(() => remote.locator("#result").textContent()).toBe("got 123456");
      expect(await field.inputValue()).toBe("");

      // Backspace on an empty field, and Tab, act on the page.
      await field.press("Backspace");
      await expect.poll(() => typed(remote)).toBe("12345");
      await phone.getByRole("button", { name: "Tab key" }).tap();
      await expect.poll(() => remote.evaluate(() => document.activeElement?.getAttribute("aria-label") ?? "")).not.toBe("Digit 6");
      // The field stays in view, and a tap on the picture leaves it open and focused.
      await phone.touchscreen.tap(box.x, (await onPhone(phone, remote, '[aria-label="Digit 1"]')).y);
      expect(await field.evaluate((e) => e === document.activeElement)).toBe(true);
      await field.fill("never sent");
      await phone.getByRole("button", { name: "Close keyboard" }).tap();
      await phone.getByRole("button", { name: "Open keyboard" }).tap();
      expect(await field.inputValue()).toBe("");
      await phone.getByRole("button", { name: "Close keyboard" }).tap();
      expect(await phone.content()).not.toContain("never sent");

      // Back to the whole page, where one finger scrolls it.
      await phone.getByRole("button", { name: "Reset zoom to fit" }).first().tap();
      await expect.poll(async () => (await canvas.boundingBox())?.width).toBe(narrow?.width);
      const middle = await canvas.boundingBox();
      if (!middle) throw new Error("no picture");
      const centre = { x: middle.x + middle.width / 2, y: middle.y + middle.height / 2 };
      await drag(touch, centre, { x: centre.x, y: centre.y - 80 });
      await expect.poll(() => remote.evaluate(() => window.scrollY)).toBeGreaterThan(100);
      await shots(phone, `${size}-4-scrolled`);

      // Sideways.
      await phone.setViewportSize({ width: viewport.height, height: viewport.width });
      await phone.getByRole("button", { name: "Finish" }).waitFor();
      await shots(phone, `${size}-5-sideways`);
      expect(await smallTargets(phone)).toEqual([]);
      await phone.getByRole("button", { name: "Open keyboard" }).tap();
      await shots(phone, `${size}-6-sideways-typing`);
      // One row, so that the picture keeps most of the height.
      expect((await phone.locator(".typing-bar").boundingBox())?.height ?? 99).toBeLessThanOrEqual(50);
      expect(await smallTargets(phone)).toEqual([]);
      await phone.getByRole("button", { name: "Close keyboard" }).tap();
      await phone.setViewportSize(viewport);

      await phone.getByRole("button", { name: "Run actions" }).tap();
      await shots(phone, `${size}-7-run-actions`);
      await phone.keyboard.press("Escape");
      await phone.getByRole("button", { name: "Finish" }).tap();
      await expect.poll(async () => (await get(id)).status).toBe("done");
      await phone.getByRole("heading", { name: "This link's session has ended" }).waitFor();
      await shots(phone, `${size}-8-ended`);
      await profile.close();
      await context.close();
    });
  }

  it("does it signed in too: takes control, types, finishes and says so", async () => {
    const run = await api.call("runs.manual", { body: { profile: "acct-a", url: `${site.url}/code-boxes` } });
    await expect.poll(async () => (await get(run.id)).status).toBe("needs_takeover");
    const context = await chrome.newContext({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true });
    const phone = await context.newPage();
    phone.setDefaultTimeout(30_000);
    await phone.goto(`${server.url}/login`);
    await phone.getByLabel("Password", { exact: true }).fill("a long password");
    await phone.getByRole("button", { name: "Sign in" }).tap();
    await phone.waitForURL((u) => !u.pathname.endsWith("/login"));
    await phone.goto(`${server.url}/profiles/acct-a/live`);
    await phone.getByText("Waiting for someone.").waitFor();
    await shots(phone, "390-10-signed-in-waiting");
    // Watching: nothing to type with, and a tap does nothing.
    expect(await phone.getByRole("button", { name: "Open keyboard" }).count()).toBe(0);
    await phone.getByRole("button", { name: "Take control" }).tap();
    await phone.getByRole("button", { name: "Finish" }).waitFor();
    await phone.getByRole("button", { name: "Open keyboard" }).tap();
    await phone.getByRole("button", { name: "Hide typed text" }).tap();
    expect(await phone.getByLabel("Text to type into the page").getAttribute("type")).toBe("password");
    await phone.getByRole("button", { name: "Close keyboard" }).tap();
    await phone.getByRole("button", { name: "Finish" }).tap();
    await phone.getByText("Finished. The run is done.").waitFor();
    await shots(phone, "390-11-signed-in-finished");
    await phone.getByRole("button", { name: "Back to run" }).tap();
    await phone.waitForURL((u) => u.pathname === `/runs/${run.id}`);
    await context.close();
  });

  it("leaves no button pressed after a cut-off touch, and releases the run from the menu", async () => {
    const { id, phone, context, profile, remote, touch } = await takeOver({ width: 390, height: 844 });
    await remote.evaluate(() => {
      const seen: string[] = [];
      Object.assign(window, { seen });
      for (const type of ["mousedown", "mouseup", "contextmenu"])
        addEventListener(type, (e) => seen.push(`${type}:${(e as MouseEvent).button}`), true);
    });
    const seen = () => remote.evaluate(() => (window as unknown as { seen: string[] }).seen);
    const at = await onPhone(phone, remote, "h1");
    await fingers(touch, "touchStart", [at]);
    await fingers(touch, "touchCancel", []);
    await spread(touch, at, 60, 62);
    // A long press is one whole right click.
    await fingers(touch, "touchStart", [at]);
    await new Promise((r) => setTimeout(r, 700));
    await fingers(touch, "touchEnd", []);
    await expect.poll(seen).toEqual(["mousedown:2", "contextmenu:2", "mouseup:2"]);
    // A tap is one click, not two from the browser's own mouse events as well.
    await phone.touchscreen.tap(at.x, at.y);
    await expect.poll(seen).toEqual(["mousedown:2", "contextmenu:2", "mouseup:2", "mousedown:0", "mouseup:0"]);
    await new Promise((r) => setTimeout(r, 500));
    expect(await seen()).toHaveLength(5);

    // With a menu open, a tap on the picture only closes it.
    for (const name of ["Run actions", "Browser actions"]) {
      await phone.getByRole("button", { name }).tap();
      await phone.getByRole("menu").waitFor();
      await phone.touchscreen.tap(at.x, at.y);
      await expect.poll(() => phone.getByRole("menu").count()).toBe(0);
      await new Promise((r) => setTimeout(r, 500));
      expect(await seen()).toHaveLength(5);
    }

    await phone.getByRole("button", { name: "Run actions" }).tap();
    await phone.getByRole("menuitem", { name: "Release" }).tap();
    await expect.poll(async () => (await get(id)).controller).toBeNull();
    await phone.getByRole("button", { name: "Take control" }).waitFor();
    await shots(phone, "390-9-released");
    await profile.close();
    await context.close();
  });
});
