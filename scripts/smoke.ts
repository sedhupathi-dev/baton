/**
 * Host check: can this machine run baton's browsers? Starts Xvfb and the configured Chrome (BATON_CHROME, else found
 * on PATH), opens the test site, takes a screenshot, then stacks a second browser on the same display and checks
 * that both keep sending live-view (screencast) frames. Prints a short report; exit code 1 if a check fails.
 *
 *   pnpm smoke            # BATON_CHROME=/path/to/chrome pnpm smoke
 */
import { mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startFixtureSite } from "@baton/fixture-site";
import { findChrome, launchChrome, type RunningChrome, startXvfb, type Xvfb } from "@baton/server";
import { type Browser, chromium, type Page } from "playwright-core";

const SAMPLE_MS = 3000;
const MIN_FPS = 2;

type Check = { name: string; ok: boolean; detail: string };
const checks: Check[] = [];
const check = (name: string, ok: boolean, detail: string) => checks.push({ name, ok, detail });

/**
 * Memory (MB) of every process started for this profile folder: the browser and its helpers. Uses PSS, which splits
 * memory shared between processes fairly; summing RSS would count shared pages once per process.
 */
async function profileMemoryMb(userDataDir: string): Promise<number> {
  let kb = 0;
  for (const pid of await readdir("/proc").catch(() => [])) {
    if (!/^\d+$/.test(pid)) continue;
    const cmdline = await readFile(`/proc/${pid}/cmdline`, "utf8").catch(() => "");
    if (!cmdline.includes(`--user-data-dir=${userDataDir}`)) continue;
    const rollup = await readFile(`/proc/${pid}/smaps_rollup`, "utf8").catch(() => "");
    kb += Number(rollup.match(/^Pss:\s+(\d+)/m)?.[1] ?? 0);
  }
  return Math.round(kb / 1024);
}

/** Frames per second a CDP screencast of `page` delivers over SAMPLE_MS. */
async function screencastFps(page: Page): Promise<number> {
  const cdp = await page.context().newCDPSession(page);
  let frames = 0;
  cdp.on("Page.screencastFrame", (f: { sessionId: number }) => {
    frames++;
    void cdp.send("Page.screencastFrameAck", { sessionId: f.sessionId }).catch(() => {});
  });
  await cdp.send("Page.startScreencast", { format: "jpeg", quality: 50, everyNthFrame: 1 });
  await new Promise((r) => setTimeout(r, SAMPLE_MS));
  await cdp.send("Page.stopScreencast").catch(() => {});
  await cdp.detach().catch(() => {});
  return frames / (SAMPLE_MS / 1000);
}

async function open(chrome: RunningChrome): Promise<{ browser: Browser; page: Page }> {
  const browser = await chromium.connectOverCDP(`http://127.0.0.1:${chrome.port}`);
  const page = browser.contexts()[0]?.pages()[0];
  if (!page) throw new Error("the browser has no open page");
  await page.waitForLoadState("load");
  return { browser, page };
}

async function main() {
  const site = await startFixtureSite();
  const work = await mkdtemp(join(tmpdir(), "baton-smoke-"));
  const started: { stop: () => void }[] = [];
  const connections: Browser[] = [];
  try {
    const executable = findChrome({ configured: process.env.BATON_CHROME });
    const xvfb: Xvfb = await startXvfb();
    started.push(xvfb);
    check("xvfb", true, `display :${xvfb.display}`);

    const launch = async (name: string) => {
      const userDataDir = join(work, name);
      const chrome = await launchChrome({
        executable,
        userDataDir,
        screen: { kind: "xvfb", display: xvfb.display },
        url: `${site.url}/clock`,
      });
      started.push(chrome);
      const opened = await open(chrome);
      connections.push(opened.browser);
      return { ...opened, chrome, userDataDir };
    };

    const a = await launch("a");
    const version = (await (await fetch(`http://127.0.0.1:${a.chrome.port}/json/version`)).json()) as { Browser: string };
    check("chrome", true, `${version.Browser} (${executable})`);

    const shot = join(work, "a.png");
    await a.page.screenshot({ path: shot });
    const heading = await a.page.locator("#clock").textContent();
    check("page + screenshot", /^\d\d:\d\d:\d\d/.test(heading ?? ""), `clock shows ${heading}, screenshot ${shot}`);
    check("normal Chrome window", !(await a.page.evaluate(() => navigator.webdriver)), "navigator.webdriver is false");

    // Second browser at the same window position: it covers the first one completely.
    const b = await launch("b");
    const [fpsA, fpsB] = await Promise.all([screencastFps(a.page), screencastFps(b.page)]);
    check("live view, covered window", fpsA >= MIN_FPS, `${fpsA.toFixed(1)} frames/s (needs ≥ ${MIN_FPS})`);
    check("live view, top window", fpsB >= MIN_FPS, `${fpsB.toFixed(1)} frames/s (needs ≥ ${MIN_FPS})`);

    const [memA, memB] = await Promise.all([profileMemoryMb(a.userDataDir), profileMemoryMb(b.userDataDir)]);
    check("memory per browser", true, `${memA} MB and ${memB} MB (all Chrome processes of each profile)`);
  } catch (e) {
    check("run", false, (e as Error).message);
  } finally {
    await Promise.all(connections.map((c) => c.close().catch(() => {})));
    for (const s of started.reverse()) s.stop();
    await site.stop();
    await new Promise((r) => setTimeout(r, 500)); // let Chrome release its profile before removing it
    if (checks.every((c) => c.ok)) await rm(work, { recursive: true, force: true });
  }

  for (const c of checks) process.stdout.write(`${c.ok ? "ok  " : "FAIL"}  ${c.name.padEnd(26)} ${c.detail}\n`);
  process.exitCode = checks.every((c) => c.ok) ? 0 : 1;
}

await main();
