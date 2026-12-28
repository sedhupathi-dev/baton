/**
 * Runs end to end: the real server registers the example automation, forks run processes, and they drive the
 * profile's real Chrome against the test site. Skipped when Chrome or Xvfb is missing. More in `runs-control.test.ts`.
 */
import { readFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { socketFetch } from "@baton/shared/socket";
import { describe, expect, it } from "vitest";
import { missingPrerequisite } from "./helpers.ts";
import {
  api,
  done,
  EXAMPLE,
  home,
  listing,
  listings,
  messages,
  scenario,
  settled,
  signIn,
  site,
  start,
  useBaton,
  withBrowser,
} from "./runs-setup.ts";

const missing = missingPrerequisite();
if (missing) console.warn(`skipping the end-to-end tests: ${missing}`);
const VISIT = resolve("tests/e2e/automations/visit.ts");
const DOWNLOAD = resolve("tests/e2e/automations/download.ts");

describe.skipIf(missing !== null)("runs with real browsers", () => {
  useBaton();

  it("registers the example automation by path", async () => {
    const a = await api.call("automations.add", { body: { path: EXAMPLE } });
    expect(a).toMatchObject({ name: "upload-listing", error: null, info: { start: "open", items: true } });
    expect(a.info?.steps.map((s) => `${s.name}${s.once ? " (once)" : ""}`)).toEqual(["open", "details", "photo (once)", "check"]);
    expect(a.info?.inputSchema).toMatchObject({ type: "object", required: ["site", "listings"] });
    expect(a.info?.actions).toEqual([{ name: "back-to-form", describe: expect.stringMatching(/fresh new-listing form/) }]);
    expect(a.info?.screens).toEqual([
      { name: "cookie-banner", kind: "close", describe: "clicks its close control", resumesWhenSolved: false },
      { name: "announcement", kind: "close", describe: "presses Escape", resumesWhenSolved: false },
      { name: "tour", kind: "close", describe: "clicks its close control", resumesWhenSolved: false },
      { name: "captcha", kind: "handover", describe: expect.stringMatching(/verify you're human/), resumesWhenSolved: true },
    ]);
    expect(a.info).toMatchObject({ pace: "normal", networkRetry: true });
  }, 60_000);

  it("hands over when signed out, with a screenshot and the page as text, and goes on by itself once signed in", async () => {
    const run = await settled((await start([listing("Brass lamp")])).id);
    expect(run).toMatchObject({
      status: "needs_takeover",
      step: "open",
      reason: "Signed out of the site: sign in from View browser",
    });
    expect(run.files.map((f) => f.name)).toEqual(
      expect.arrayContaining(["failed-open.png", "failed-open.aria.txt", "failure.json", "log.jsonl"]),
    );
    const res = await socketFetch(join(home, "baton.sock"))(`http://baton.local/api/runs/${run.id}/files/failed-open.aria.txt`);
    expect(await res.text()).toMatch(/textbox "Username"/);

    expect(run.solveCheck).toEqual({ state: "watching", resumesAt: null });

    // The tab is kept on the sign-in page: sign in there, as a person would in the live view; baton sees it and
    // the run goes on from the step that stopped.
    await signIn();
    const end = await done(run.id);
    expect(end).toMatchObject({ status: "done", solveCheck: null });
    expect(await messages(run.id)).toEqual(
      expect.arrayContaining(["solved (Signed out of the site: sign in from View browser): resuming", "resumed at open (item 1) by baton"]),
    );
    expect((await listings()).map((l) => l.title)).toEqual(["Brass lamp"]);
    await expect.poll(() => withBrowser(async (pages) => pages.length)).toBe(1);
  }, 90_000);

  it("creates a listing per item and hands back the result", async () => {
    const run = await settled((await start([listing("Brass lamp"), listing("Clay pot")])).id);
    expect(run).toMatchObject({ status: "done", item: { index: 2, total: 2 }, reason: null });
    const created = (await listings()).slice(-2);
    expect(created.map((l) => l.title)).toEqual(["Brass lamp", "Clay pot"]);
    expect(run.result).toEqual({ created: created.map((l) => l.id) });
    expect(run.files.map((f) => f.name)).toContain("photo-added.png");
    const log = await api.call("runs.log", { params: { id: run.id } });
    expect(log.lines.map((l) => l.message)).toEqual(
      expect.arrayContaining([
        "filling Brass lamp",
        "filling Clay pot",
        "done",
        expect.stringMatching(/^page → 127\.0\.0\.1:\d+\/listings\/new$/),
      ]),
    );
    // the run's tab is closed; the browser stays for the next run
    expect(await withBrowser(async (pages) => pages.length)).toBe(1);
  }, 90_000);

  it("closes the site's popups by their own buttons and goes on, with a picture of each the first times", async () => {
    await scenario({ cookieBanner: true, popup: "always" });
    const run = await settled((await start([listing("Reed mat"), listing("Jute bag")])).id);
    await scenario({ cookieBanner: false, popup: "never" });
    expect(run).toMatchObject({ status: "done", reason: null });
    const log = await messages(run.id);
    expect(log).toEqual(expect.arrayContaining([expect.stringMatching(/^closed cookie-banner \(screen-cookie-banner-1\.png\)$/)]));
    expect(log.filter((m) => m.startsWith("closed announcement")).length).toBeGreaterThanOrEqual(2);
    expect(log).toEqual(expect.arrayContaining([expect.stringMatching(/^closed announcement \(2nd time\)/)]));
    expect(run.files.map((f) => f.name)).toEqual(expect.arrayContaining(["screen-cookie-banner-1.png", "screen-announcement-1.png"]));
    expect((await listings()).slice(-2).map((l) => l.title)).toEqual(["Reed mat", "Jute bag"]);
  }, 90_000);

  it("stops for a captcha as soon as it shows, and goes on by itself once a person ticks it", async () => {
    await scenario({ captcha: true });
    const run = await settled((await start([listing("Cane chair")])).id);
    expect(run).toMatchObject({
      status: "needs_takeover",
      reason: "The site asks to verify you're human: tick it in View browser",
      solveCheck: { state: "watching" },
    });
    expect(run.files.map((f) => f.name)).toEqual(expect.arrayContaining([expect.stringMatching(/^failed-\w+\.png$/)]));
    const takeover = (await api.call("events.list", { query: { limit: 500 } })).findLast(
      (e) => e.type === "run.needs_takeover" && e.subject === run.id,
    );
    expect(takeover?.data).toMatchObject({ resumesWhenSolved: true });
    await scenario({ captcha: false });
    // A person takes control in the live view and ticks it: baton gives them a few seconds, then goes on.
    const { claimId } = await api.call("runs.claim", { params: { id: run.id }, body: { as: "Sam" } });
    expect((await api.call("runs.get", { params: { id: run.id } })).solveCheck?.state).toBe("paused"); // an agent (CLI) holds it
    await api.call("runs.release", { params: { id: run.id }, body: { claim: claimId } });
    await withBrowser(async (pages) => {
      const tab = pages.find((p) => p.url().includes("/listings/new") || p.url().includes("/dashboard"));
      if (!tab) throw new Error(`no run tab among ${pages.map((p) => p.url()).join(", ")}`);
      await tab.getByRole("button", { name: "I'm not a robot" }).click();
    });
    const end = await done(run.id);
    expect(end).toMatchObject({ status: "done" });
    expect(await messages(run.id)).toEqual(
      expect.arrayContaining([expect.stringMatching(/^screen captcha: /), expect.stringMatching(/^solved/)]),
    );
  }, 90_000);

  it("waits out a dropped connection and runs the step again; types at the run's pace", async () => {
    await api.call("automations.add", { body: { path: VISIT } });
    // Offline until the run has noticed, however long its browser took to open.
    await scenario({ offlineForMs: 60_000 });
    const visit = await api.call("runs.start", {
      body: { automation: "visit", profile: "acct-a", input: { site: site.url, title: "Typed key by key" } },
    });
    await expect.poll(() => messages(visit.id), { timeout: 45_000 }).toContainEqual(expect.stringMatching(/^the connection dropped /));
    await scenario({ offlineForMs: 0 });
    const run = await settled(visit.id);
    expect(run).toMatchObject({ status: "done", pace: "brisk", result: { typed: "Typed key by key" } });
    expect(await messages(run.id)).toEqual(
      expect.arrayContaining([
        expect.stringMatching(/^the connection dropped \(page\.goto: net::ERR_EMPTY_RESPONSE.*\); trying open again in \d+ s \(1 of 4\)$/),
        "the connection works; running open again",
      ]),
    );
    expect(((await (await fetch(`${site.url}/__state`)).json()) as { dropped: number }).dropped).toBeGreaterThan(0);
  }, 90_000);

  it("stops for a takeover when the connection keeps dropping", async () => {
    await scenario({ offlineForMs: 60_000 });
    const visit = await api.call("runs.start", {
      body: { automation: "visit", profile: "acct-a", input: { site: site.url, title: "x" }, pace: "careful" },
    });
    const run = await settled(visit.id);
    await scenario({ offlineForMs: 0 });
    expect(run).toMatchObject({ status: "needs_takeover", pace: "careful" });
    expect(run.reason).toMatch(/^open failed: page\.goto: net::ERR_EMPTY_RESPONSE.*\(the connection dropped 5 times\)$/s);
    await api.call("runs.stop", { params: { id: run.id } });
  }, 90_000);

  it("stops on a changed page with the failing screen kept", async () => {
    await scenario({ variant: "b" });
    const run = await settled((await start([listing("Wool rug")])).id);
    await scenario({ variant: "a" });
    expect(run).toMatchObject({ status: "needs_takeover", step: "details", unfinishedStep: "details" });
    expect(run.reason).toMatch(/^details failed: .*Title/s);
    expect(run.error?.url).toBe(`${site.url}/listings/new`);
    expect(run.files.map((f) => f.name)).toEqual(expect.arrayContaining(["failed-details.png", "failure.json"]));
    expect(await withBrowser(async (pages) => pages.some((p) => p.url() === `${site.url}/listings/new`))).toBe(true);
    await api.call("runs.stop", { params: { id: run.id } });
  }, 90_000);

  it("starts a hook command on a takeover, and the command reaches baton through the socket", async () => {
    const out = join(home, "hook-out.json");
    const bin = resolve("packages/baton/src/bin.ts");
    const hook = await api.call("hooks.add", {
      body: { on: ["run.needs_takeover"], command: `node ${bin} runs show "$BATON_RUN_ID" --json > ${out}` },
    });
    await scenario({ variant: "b" });
    const stuck = await settled((await start([listing("Glass vase")])).id);
    await scenario({ variant: "a" });
    expect(stuck.status).toBe("needs_takeover");
    await expect
      .poll(async () => JSON.parse(await readFile(out, "utf8").catch(() => "null")) as { id: string; status: string } | null, {
        timeout: 30_000,
      })
      .toMatchObject({ id: stuck.id, status: "needs_takeover" });
    await api.call("hooks.delete", { params: { id: hook.id } });
    await api.call("runs.stop", { params: { id: stuck.id } });
  }, 120_000);

  it("gives each of two runs in one browser its own download", async () => {
    // Each connection sets Chrome's download folder for the whole browser; the second run connecting while the
    // first waits must not take the first one's download away.
    await api.call("automations.add", { body: { path: DOWNLOAD } });
    await api.call("profiles.patch", { params: { name: "acct-a" }, body: { set: { runsPerProfile: "unrestricted" } } });
    try {
      const download = (n: string, waitMs: number) =>
        api.call("runs.start", {
          body: { automation: "download", profile: "acct-a", input: { site: site.url, n, waitMs, saveTo: join(home, `saved-${n}.txt`) } },
        });
      const first = await download("first", 4000);
      await expect.poll(async () => (await messages(first.id)).some((m) => m.endsWith("/download")), { timeout: 30_000 }).toBe(true);
      const second = await settled((await download("second", 0)).id);
      expect(second).toMatchObject({ status: "done", result: { saved: "report second" } });
      expect(await settled(first.id)).toMatchObject({ status: "done", result: { saved: "report first" } });
    } finally {
      await api.call("profiles.patch", { params: { name: "acct-a" }, body: { unset: ["runsPerProfile"] } });
    }
  }, 90_000);
});
