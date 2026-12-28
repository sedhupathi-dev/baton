/**
 * Runs end to end, second part (see `runs.test.ts`): people and agents taking over, breaks, stopping, and the server
 * restarting. Skipped when Chrome or Xvfb is missing.
 */
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { PageCommand } from "@baton/shared";
import { describe, expect, it } from "vitest";
import { missingPrerequisite } from "./helpers.ts";
import {
  api,
  done,
  EXAMPLE,
  home,
  listing,
  scenario,
  server,
  settled,
  signIn,
  site,
  start,
  startBaton,
  useBaton,
  withBrowser,
} from "./runs-setup.ts";

const missing = missingPrerequisite();
if (missing) console.warn(`skipping the end-to-end tests: ${missing}`);

describe.skipIf(missing !== null)("runs with real browsers: control", () => {
  useBaton();

  // Every test below needs the profile signed in.
  it("signs in once, on the first run's sign-in page", async () => {
    await api.call("automations.add", { body: { path: EXAMPLE } });
    const run = await settled((await start([listing("Signed in")])).id);
    expect(run).toMatchObject({ status: "needs_takeover", step: "open" });
    await signIn();
    expect(await done(run.id)).toMatchObject({ status: "done" });
  }, 90_000);

  it("is taken over, fixed by hand, and resumed at a step in the same tab, then finishes", async () => {
    await scenario({ variant: "b" });
    const stuck = await settled((await start([listing("Copper jug")])).id);
    expect(stuck).toMatchObject({ status: "needs_takeover", step: "details" });
    const { claimId } = await api.call("runs.claim", { params: { id: stuck.id }, body: { as: "e2e-agent" } });
    expect(await api.call("runs.claim", { params: { id: stuck.id }, body: { as: "someone-else" } }).catch((e: Error) => e.message)).toMatch(
      /controlled by e2e-agent/,
    );
    // The "agent" uses baton's page tools on the run's kept tab: look, fill the changed form, move on.
    const page = (command: PageCommand) => api.call("runs.page", { params: { id: stuck.id }, body: { claim: claimId, command } });
    expect((await page({ kind: "snapshot" })).text).toMatch(/textbox "Listing title"/);
    const shot = await page({ kind: "screenshot" });
    expect(shot.file?.path).toMatch(/takeover-\d+\.png$/);
    // Every page tool on another page first, then the automation's action brings the tab back to the form.
    const result = () => page({ kind: "eval", code: "return await page.locator('#result').textContent();" });
    await page({ kind: "goto", url: `${site.url}/dialogs` });
    await page({ kind: "select", target: { label: "Colour" }, option: "Blue" });
    expect(await result()).toMatchObject({ value: "colour: blue" });
    const upload = join(home, "lamp.png");
    await writeFile(upload, "not really a png");
    await page({ kind: "upload", target: { label: "Choose file" }, files: [upload] });
    expect(await result()).toMatchObject({ value: "lamp.png" });
    await page({ kind: "press", key: "Tab", target: { label: "Colour" } });
    expect(await page({ kind: "eval", code: "return await page.evaluate(() => document.activeElement?.id);" })).toMatchObject({
      value: "help",
    });
    await page({ kind: "action", name: "back-to-form" });
    expect(await page({ kind: "eval", code: "return new URL(page.url()).pathname;" })).toMatchObject({ value: "/listings/new" });
    expect((await api.call("runs.log", { params: { id: stuck.id } })).lines.map((l) => l.message)).toContain(
      "back on the new-listing form",
    );
    await page({ kind: "fill", target: { label: "Listing title" }, value: "Copper jug" });
    await page({ kind: "fill", target: { label: "Price" }, value: "450" });
    await page({ kind: "fill", target: { role: "combobox", name: "Category" }, value: "Home > Decor" });
    await page({ kind: "click", target: { role: "option", name: "Home > Decor", exact: true } });
    await page({ kind: "click", target: { role: "button", name: "Continue" } });
    expect(await page({ kind: "eval", code: "await page.waitForURL('**/photo'); return new URL(page.url()).pathname;" })).toMatchObject({
      value: "/listings/new/photo",
    });
    const missing = await page({ kind: "click", target: { role: "button", name: "No such button" } }).catch((e: Error) => e);
    expect(missing).toMatchObject({ code: "page_failed" });
    expect(await page({ kind: "action", name: "nope" }).catch((e: Error) => e.message)).toMatch(
      /has no action "nope" \(actions: back-to-form\)/,
    );
    await scenario({ variant: "a" });
    await api.call("runs.resume", { params: { id: stuck.id }, body: { claim: claimId, from: "photo" } });
    const end = await settled(stuck.id);
    expect(end).toMatchObject({ status: "done", result: { created: [expect.any(String)] } });
    const state = (await (await fetch(`${site.url}/__state`)).json()) as { listings: { title: string }[] };
    expect(state.listings.filter((l) => l.title === "Copper jug")).toHaveLength(1);
    expect(await withBrowser(async (pages) => pages.length)).toBe(1);
  }, 120_000);

  it("hands control over from the running script after the current step, then goes on when resumed", async () => {
    await scenario({ latencyMs: 1500 });
    const run = await start([listing("Tin box")]);
    await expect.poll(async () => (await api.call("runs.get", { params: { id: run.id } })).step).toBe("open");
    const { claimId } = await api.call("runs.claim", { params: { id: run.id }, body: { as: "a person", when: "step" } });
    const handed = await settled(run.id);
    expect(handed).toMatchObject({ status: "needs_takeover", controller: { name: "a person" }, unfinishedStep: null, step: "details" });
    expect(handed.reason).toBe("handed to a person after open");
    await scenario({ latencyMs: 0 });
    await api.call("runs.resume", { params: { id: run.id }, body: { claim: claimId } });
    const end = await settled(run.id);
    expect({ status: end.status, reason: end.reason }).toEqual({ status: "done", reason: null });
  }, 120_000);

  it("rests between listings with its browser closed, then comes back to finish", async () => {
    const run = await api.call("runs.start", {
      body: {
        automation: "upload-listing",
        profile: "acct-a",
        input: { site: site.url, listings: [listing("Oak tray"), listing("Pine tray")], breakEvery: 1, breakSeconds: 3 },
      },
    });
    await expect
      .poll(async () => (await api.call("runs.get", { params: { id: run.id } })).status, { timeout: 60_000 })
      .toMatch(/^(resting|needs_takeover|failed|done)$/);
    const rested = await api.call("runs.get", { params: { id: run.id } });
    expect({ status: rested.status, reason: rested.reason }).toEqual({ status: "resting", reason: null });
    await expect.poll(async () => (await api.call("browsers.list")).length, { timeout: 20_000 }).toBe(0); // the break let the browser go
    await expect.poll(async () => (await api.call("runs.get", { params: { id: run.id } })).status, { timeout: 60_000 }).toBe("done");
    const end = await api.call("runs.get", { params: { id: run.id } });
    expect(end.result).toMatchObject({ created: [expect.any(String), expect.any(String)] });
    const log = (await api.call("runs.log", { params: { id: run.id } })).lines.map((l) => l.message);
    expect(log).toEqual(expect.arrayContaining([expect.stringMatching(/^resting until /), "the break is over; queued again"]));
  }, 120_000);

  it("stops a running run promptly", async () => {
    await scenario({ latencyMs: 30_000 });
    const queued = await start([listing("Slow one")]);
    await expect.poll(async () => (await api.call("runs.get", { params: { id: queued.id } })).step).toBe("open");
    const began = Date.now();
    const stopped = await api.call("runs.stop", { params: { id: queued.id } });
    await scenario({ latencyMs: 0 });
    expect(stopped.status).toBe("stopped");
    expect(Date.now() - began).toBeLessThan(15_000);
  }, 90_000);

  it("continues a run after the server restarts mid-run", async () => {
    await scenario({ latencyMs: 2000 });
    const run = await start([listing("Tea set")]);
    await expect.poll(async () => (await api.call("runs.get", { params: { id: run.id } })).step, { timeout: 30_000 }).toBe("details");
    await server.stop(); // its run processes stop with it; the browser keeps running
    await scenario({ latencyMs: 0 });
    await startBaton();
    const end = await settled(run.id);
    expect(end).toMatchObject({ status: "done", result: { created: [expect.any(String)] } });
    const types = (await api.call("events.list", { query: { limit: 500 } })).filter((e) => e.subject === run.id).map((e) => e.type);
    expect(types).toEqual(expect.arrayContaining(["run.queued", "run.started", "run.done"]));
    expect(types.filter((t) => t === "run.started")).toHaveLength(2);
    expect(await withBrowser(async (pages) => pages.length)).toBe(1);
  }, 120_000);
});
