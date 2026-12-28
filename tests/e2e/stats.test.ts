/**
 * Run statistics end to end with real browsers: one run taken over by an agent through the CLI and one taken over by a
 * person in the web UI, then checking the recorded numbers in the API, CLI, and web UI.
 */
import { execFile } from "node:child_process";
import { resolve } from "node:path";
import { promisify } from "node:util";
import { findChrome } from "@baton/server";
import { type Browser, chromium, type Page } from "playwright-core";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { missingPrerequisite } from "./helpers.ts";
import { api, done, EXAMPLE, home, listing, scenario, server, settled, signIn, site, start, useBaton } from "./runs-setup.ts";

const execFileAsync = promisify(execFile);
const CLI_BIN = resolve("packages/cli/src/bin.ts");
const PASSWORD = "a long password";

const missing = missingPrerequisite();
if (missing) console.warn(`skipping the stats end-to-end tests: ${missing}`);

async function runCli(args: string[], env: Record<string, string> = {}): Promise<string> {
  const { stdout } = await execFileAsync(process.execPath, [CLI_BIN, ...args], {
    env: { ...process.env, BATON_HOME: home, ...env },
    timeout: 45_000,
  });
  return stdout.trim();
}

describe.skipIf(missing !== null)("run statistics end to end", () => {
  useBaton();

  let viewerBrowser: Browser;
  let viewer: Page;

  beforeAll(async () => {
    viewerBrowser = await chromium.launch({ executablePath: findChrome() ?? undefined, headless: true });
    const ctx = await viewerBrowser.newContext({ viewport: { width: 1280, height: 800 } });
    viewer = await ctx.newPage();
    viewer.setDefaultTimeout(60_000);
    // `web.test.ts` rebuilds `packages/web/dist` in its own `beforeAll` when browser suites run in parallel;
    // retry loading `/login` if `dist` was momentarily mid-build.
    const deadline = Date.now() + 60_000;
    for (;;) {
      const res = await viewer.goto(`${server.url}/login`, { waitUntil: "domcontentloaded" }).catch(() => null);
      const ready =
        res?.status() === 200 &&
        (await viewer
          .getByLabel("Password", { exact: true })
          .waitFor({ state: "visible", timeout: 3000 })
          .then(() => true)
          .catch(() => false));
      if (ready) break;
      if (Date.now() >= deadline) throw new Error("login page did not become ready within 60s");
      await new Promise((r) => setTimeout(r, 500));
    }
    await viewer.getByLabel("Password", { exact: true }).fill(PASSWORD);
    await viewer.getByRole("button", { name: "Sign in" }).click();
    await viewer.waitForURL((u) => !u.pathname.endsWith("/login"), { timeout: 30_000 });
  }, 120_000);

  afterAll(async () => {
    await viewerBrowser?.close().catch(() => {});
  }, 30_000);

  it("records CLI agent takeover and web UI person takeover, and shows matching numbers in API, CLI, and web UI", async () => {
    await api.call("automations.add", { body: { path: EXAMPLE } });

    // Run 1: sign in on the login page (no claim -> finishes without help).
    const r1 = await settled((await start([listing("Brass tray")])).id);
    expect(r1).toMatchObject({ status: "needs_takeover", step: "open" });
    await signIn();
    expect(await done(r1.id)).toMatchObject({ status: "done" });

    // Run 2: taken over by an agent through the real CLI (including usable + changes snapshots).
    await scenario({ variant: "b" });
    const r2 = await settled((await start([listing("Copper mug")])).id);
    expect(r2).toMatchObject({ status: "needs_takeover", step: "details" });

    const claimedJson = JSON.parse(await runCli(["takeover", "claim", r2.id, "--as", "cli-agent", "--json"])) as {
      claimId: string;
    };
    const snap1 = JSON.parse(await runCli(["page", "snapshot", r2.id, "--claim", claimedJson.claimId, "--usable", "--json"])) as {
      text: string | null;
    };
    expect(snap1.text).toBeTruthy();
    const snap2 = JSON.parse(
      await runCli(["page", "snapshot", r2.id, "--claim", claimedJson.claimId, "--usable", "--changes", "--json"]),
    ) as { text: string | null };
    expect(snap2.text).toBeTruthy();

    await scenario({ variant: "a" });
    await runCli(["resume", r2.id, "--claim", claimedJson.claimId, "--from", "open"]);
    const r2Done = await done(r2.id);
    expect(r2Done.stats).not.toBeNull();
    expect(r2Done.stats?.counts.pageCommands.snapshot).toBe(2);
    expect(r2Done.stats?.counts.pageTextChars).toBe((snap1.text?.length ?? 0) + (snap2.text?.length ?? 0));
    expect(
      r2Done.stats?.spans.some((s) => s.kind === "controlled" && s.name === "cli-agent" && s.via === "cli" && s.outcome === "resumed"),
    ).toBe(true);

    const cliShow = await runCli(["runs", "show", r2.id]);
    expect(cliShow).toMatch(/takeover\s+agent cli-agent \(CLI\) · .* · resumed/);

    // Run 3: taken over by a person in the web UI (held at the end, then resumed to finish).
    const r3Started = await api.call("runs.start", {
      body: {
        automation: "upload-listing",
        profile: "acct-a",
        input: { site: site.url, listings: [listing("Oak bowl")] },
        pace: "brisk",
        handoverAtEnd: true,
      },
    });
    const r3 = await settled(r3Started.id);
    expect(r3).toMatchObject({ status: "needs_takeover", atEnd: true });

    await viewer.goto(`${server.url}/runs/${r3.id}`);
    await viewer.getByRole("button", { name: "Take control" }).click();
    await viewer.waitForURL("**/live", { timeout: 20_000 });
    await expect.poll(async () => (await api.call("runs.get", { params: { id: r3.id } })).controller?.via, { timeout: 20_000 }).toBe("web");

    await viewer.goto(`${server.url}/runs/${r3.id}`);
    await viewer.getByRole("button", { name: /Finish|Resume/ }).click();
    const r3Done = await done(r3.id);
    expect(r3Done.stats).not.toBeNull();
    expect(r3Done.stats?.spans.some((s) => s.kind === "controlled" && s.via === "web" && s.outcome === "resumed")).toBe(true);

    // Check API stats.automations
    const apiStats = await api.call("stats.automations", { query: { automation: "upload-listing" } });
    expect(apiStats.automations).toHaveLength(1);
    expect(apiStats.automations[0]).toMatchObject({
      automation: "upload-listing",
      recorded: 3,
      unrecorded: 0,
      finished: 3,
      withoutHelp: 1,
      byPerson: 1,
      byAgent: 1,
      parked: 0,
      failed: 0,
    });
    expect(apiStats.automations[0]?.medianDurationMs).not.toBeNull();

    // Check CLI `baton stats`
    const cliStatsJson = JSON.parse(await runCli(["stats", "upload-listing", "--json"])) as typeof apiStats;
    expect(cliStatsJson.automations[0]).toMatchObject({
      finished: 3,
      withoutHelp: 1,
      byPerson: 1,
      byAgent: 1,
    });
    const cliStatsText = await runCli(["stats", "upload-listing"]);
    expect(cliStatsText).toContain("upload-listing");
    expect(cliStatsText).toContain("1 (33%)");

    // Check Web UI RunPage for both taken-over runs
    await viewer.goto(`${server.url}/runs/${r2.id}`);
    const r2Panel = viewer.getByRole("region", { name: "Time and control" });
    await r2Panel.waitFor({ state: "visible", timeout: 15_000 });
    const r2Text = (await r2Panel.textContent()) ?? "";
    expect(r2Text).toContain("Agent");
    expect(r2Text).toContain("cli-agent");
    expect(r2Text).toContain("CLI");
    expect(r2Text).toContain("resumed");
    expect(r2Text).toContain("Total");

    await viewer.goto(`${server.url}/runs/${r3.id}`);
    const r3Panel = viewer.getByRole("region", { name: "Time and control" });
    await r3Panel.waitFor({ state: "visible", timeout: 15_000 });
    const r3Text = (await r3Panel.textContent()) ?? "";
    expect(r3Text).toContain("Person");
    expect(r3Text).toContain("web");
    expect(r3Text).toContain("resumed");

    // Check Web UI AutomationsPage summary strip
    await viewer.goto(`${server.url}/automations`);
    const card = viewer.getByRole("region", { name: "Automation upload-listing" });
    await card.getByText(/3 finished/).waitFor({ state: "visible", timeout: 15_000 });
    const cardText = (await card.textContent()) ?? "";
    expect(cardText).toContain("3 finished");
    expect(cardText).toContain("33% without help");
    expect(cardText).toMatch(/1 .*person, 1 .*agent/);
    expect(cardText).toContain("median");
  }, 180_000);
});
