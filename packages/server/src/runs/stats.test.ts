import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { RunStats } from "@baton/shared";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { type ApiHarness, apiHarness, sampleInfo } from "../testing/api-harness.ts";
import type { ToRunner } from "./protocol.ts";
import { medianMs } from "./stats.ts";

let h: ApiHarness;

beforeEach(async () => {
  h = await apiHarness();
  await h.client.call("groups.create", { body: { name: "team" } });
  await h.client.call("profiles.create", { body: { name: "acct-a", group: "team" } });
  const file = join(h.dir, "upload-listing.ts");
  await writeFile(file, "// stand-in\n");
  h.runProcesses.infos.set(file, sampleInfo("upload-listing"));
  await h.client.call("automations.add", { body: { path: file } });
});

afterEach(() => h.cleanup());

const proc = (i = 0) => {
  const p = h.runProcesses.runs[i];
  if (!p) throw new Error(`no run process #${i}`);
  return p;
};

const totalSpanMs = (stats: RunStats) =>
  stats.totals.runningMs + stats.totals.waitingMs + stats.totals.controlledMs + stats.totals.restingMs;

function must<T>(value: T | null | undefined, what = "value"): T {
  if (value === null || value === undefined) throw new Error(`expected ${what}`);
  return value;
}

const runDurationMs = (run: { startedAt: string | null; endedAt: string | null }) =>
  Date.parse(must(run.endedAt, "endedAt")) - Date.parse(must(run.startedAt, "startedAt"));

describe("run statistics: spans and counts", () => {
  it("records start, steps finished, steps retried (including item restart), and span sum equals duration without gaps", async () => {
    const started = await h.client.call("runs.start", { body: { automation: "upload-listing", profile: "acct-a", input: {} } });
    const p = proc(0);
    p.emit({ type: "tab", targetId: "T1" });
    p.emit({ type: "started", step: "open", itemIndex: 0, itemsTotal: 1 });
    h.advance(10_000);
    // Network retry: same step started again without a checkpoint.
    p.emit({ type: "started", step: "open", itemIndex: 0, itemsTotal: 1 });
    h.advance(5_000);
    p.emit({ type: "checkpoint", position: { step: "submit", itemIndex: 0, restarts: 0 }, state: {} });
    p.emit({ type: "started", step: "submit", itemIndex: 0, itemsTotal: 1 });
    h.advance(8_000);
    // Item restart: checkpoint with restarts incremented.
    p.emit({ type: "checkpoint", position: { step: "open", itemIndex: 0, restarts: 1 }, state: {} });
    p.emit({ type: "started", step: "open", itemIndex: 0, itemsTotal: 1 });
    h.advance(7_000);
    p.emit({ type: "checkpoint", position: { step: "submit", itemIndex: 0, restarts: 1 }, state: {} });
    p.emit({ type: "started", step: "submit", itemIndex: 0, itemsTotal: 1 });
    h.advance(12_000);
    p.emit({ type: "checkpoint", position: { step: "open", itemIndex: 1, restarts: 0 }, state: {} });
    p.emit({ type: "end", ending: { status: "done", result: { ok: true }, state: {} } });
    await expect.poll(async () => (await h.client.call("runs.get", { params: { id: started.id } })).status).toBe("done");

    const run = await h.client.call("runs.get", { params: { id: started.id } });
    expect(run.stats).not.toBeNull();
    const stats = must(run.stats, "stats");
    expect(stats.spans).toHaveLength(1);
    expect(stats.spans[0]).toMatchObject({ kind: "running", name: null, via: null, outcome: null });
    expect(stats.totals).toEqual({ runningMs: 42_000, waitingMs: 0, controlledMs: 0, restingMs: 0 });
    expect(totalSpanMs(stats)).toBe(runDurationMs(run));
    expect(stats.counts).toEqual({ stepsFinished: 3, stepsRetried: 2, pageCommands: {}, pageTextChars: 0 });
  });

  it("records two takeovers (person via web and agent via cli), release, expiry, claim of expired claim, and exact duration sum", async () => {
    const started = await h.client.call("runs.start", { body: { automation: "upload-listing", profile: "acct-a", input: {} } });
    const p0 = proc(0);
    p0.emit({ type: "tab", targetId: "T1" });
    p0.emit({ type: "started", step: "submit", itemIndex: 0, itemsTotal: 1 });
    h.advance(15_000); // 15s running
    p0.emit({ type: "end", ending: { status: "needs_takeover", reason: "check form", error: null, state: {} } });
    await expect.poll(async () => (await h.client.call("runs.get", { params: { id: started.id } })).status).toBe("needs_takeover");

    // 20s waiting
    h.advance(20_000);
    // Person claims via web, holds 30s, then releases
    const webClaim = await h.runs.claim(started.id, "alex", "web");
    h.advance(30_000);
    await h.runs.release(started.id, webClaim.claimId);

    // 10s waiting, then agent-1 claims via cli and lets claim expire via tick() (default claimIdleMin is 30 min)
    h.advance(10_000);
    await h.runs.claim(started.id, "agent-1", "cli");
    h.advance(31 * 60_000);
    await h.runs.tick();

    // 5s waiting, then agent-2 claims via remote and lets it expire WITHOUT tick(), then agent-3 claims over it
    h.advance(5_000);
    await h.runs.claim(started.id, "agent-2", "remote");
    h.advance(31 * 60_000);
    const agent3 = await h.runs.claim(started.id, "agent-3", "cli");

    // agent-3 holds 25s and resumes
    h.advance(25_000);
    await h.runs.resume(started.id, { claim: agent3.claimId });
    const p1 = proc(1);
    h.advance(10_000); // 10s running
    p1.emit({ type: "checkpoint", position: { step: "open", itemIndex: 1, restarts: 0 }, state: {} });
    p1.emit({ type: "end", ending: { status: "done", result: { ok: true }, state: {} } });
    await expect.poll(async () => (await h.client.call("runs.get", { params: { id: started.id } })).status).toBe("done");

    const run = await h.client.call("runs.get", { params: { id: started.id } });
    const stats = must(run.stats, "stats");
    expect(stats.spans.map((s) => [s.kind, s.name, s.via, s.outcome])).toEqual([
      ["running", null, null, null],
      ["waiting", null, null, null],
      ["controlled", "alex", "web", "released"],
      ["waiting", null, null, null],
      ["controlled", "agent-1", "cli", "expired"],
      ["waiting", null, null, null],
      ["controlled", "agent-2", "remote", "taken"],
      ["controlled", "agent-3", "cli", "resumed"],
      ["running", null, null, null],
    ]);
    expect(stats.totals).toEqual({
      runningMs: 25_000,
      waitingMs: 35_000,
      controlledMs: 30_000 + 31 * 60_000 + 31 * 60_000 + 25_000,
      restingMs: 0,
    });
    expect(totalSpanMs(stats)).toBe(runDurationMs(run));

    // A run taken over by both a person and an agent counts once in each.
    const summary = await h.client.call("stats.automations");
    const row = must(
      summary.automations.find((a) => a.automation === "upload-listing"),
      "upload-listing stats",
    );
    expect(row).toMatchObject({
      finished: 1,
      withoutHelp: 0,
      byPerson: 1,
      byAgent: 1,
      parked: 0,
      failed: 0,
      waitingMs: 35_000,
      medianDurationMs: totalSpanMs(stats),
    });
  });

  it("opens controlled immediately with no waiting span when a control request is granted to a running script", async () => {
    const started = await h.client.call("runs.start", { body: { automation: "upload-listing", profile: "acct-a", input: {} } });
    const p0 = proc(0);
    h.advance(10_000);
    const req = await h.runs.claim(started.id, "alex", "web", "step");
    h.advance(5_000);
    p0.emit({ type: "end", ending: { status: "needs_takeover", reason: "handed to alex after open", error: null, state: {} } });
    await expect.poll(async () => (await h.client.call("runs.get", { params: { id: started.id } })).status).toBe("needs_takeover");

    h.advance(20_000);
    await h.runs.resume(started.id, { claim: req.claimId });
    h.advance(5_000);
    proc(1).emit({ type: "end", ending: { status: "done", result: null, state: {} } });
    await expect.poll(async () => (await h.client.call("runs.get", { params: { id: started.id } })).status).toBe("done");

    const run = await h.client.call("runs.get", { params: { id: started.id } });
    const stats = must(run.stats, "stats");
    expect(stats.spans.map((s) => [s.kind, s.name, s.outcome])).toEqual([
      ["running", null, null],
      ["controlled", "alex", "resumed"],
      ["running", null, null],
    ]);
    expect(stats.totals).toEqual({ runningMs: 20_000, waitingMs: 0, controlledMs: 20_000, restingMs: 0 });
    expect(totalSpanMs(stats)).toBe(runDurationMs(run));
  });

  it("closes controlled with resumed when a run resumes by its own until check", async () => {
    const started = await h.client.call("runs.start", { body: { automation: "upload-listing", profile: "acct-a", input: {} } });
    const p0 = proc(0);
    h.advance(5_000);
    p0.emit({
      type: "end",
      ending: { status: "needs_takeover", reason: "verify", error: null, state: {}, resumesWhenSolved: true },
    });
    await expect.poll(async () => (await h.client.call("runs.get", { params: { id: started.id } })).status).toBe("needs_takeover");

    h.advance(4_000);
    await h.runs.claim(started.id, "alex", "web");
    h.advance(6_000);
    // `until` check passes while person holds control -> resumes after solvedGraceMs (50ms in harness)
    p0.emit({ type: "solved" });
    await expect.poll(async () => (await h.client.call("runs.get", { params: { id: started.id } })).status).toBe("running");

    h.advance(5_000);
    proc(1).emit({ type: "end", ending: { status: "done", result: null, state: {} } });
    await expect.poll(async () => (await h.client.call("runs.get", { params: { id: started.id } })).status).toBe("done");

    const run = await h.client.call("runs.get", { params: { id: started.id } });
    expect(must(run.stats).spans.map((s) => [s.kind, s.outcome])).toEqual([
      ["running", null],
      ["waiting", null],
      ["controlled", "resumed"],
      ["running", null],
    ]);
  });

  it("records park, stop, browser gone, and rest/wake transitions", async () => {
    // 1. Park while controlled, then resume & finish
    const r1 = await h.client.call("runs.start", { body: { automation: "upload-listing", profile: "acct-a", input: {} } });
    proc(0).emit({ type: "tab", targetId: "T1" });
    h.advance(5_000);
    proc(0).emit({ type: "end", ending: { status: "needs_takeover", reason: "wait", error: null, state: {} } });
    await expect.poll(async () => (await h.client.call("runs.get", { params: { id: r1.id } })).status).toBe("needs_takeover");
    const c1 = await h.runs.claim(r1.id, "agent-1", "cli");
    h.advance(10_000);
    await h.runs.park(r1.id, { claim: c1.claimId, reason: "later" });
    const parked = await h.client.call("runs.get", { params: { id: r1.id } });
    expect(must(parked.stats).spans.map((s) => [s.kind, s.outcome, s.endedAt !== null])).toEqual([
      ["running", null, true],
      ["waiting", null, true],
      ["controlled", "parked", true],
    ]);

    // 2. Stop while controlled
    const r2 = await h.client.call("runs.start", { body: { automation: "upload-listing", profile: "acct-a", input: {} } });
    proc(1).emit({ type: "tab", targetId: "T2" });
    h.advance(3_000);
    proc(1).emit({ type: "end", ending: { status: "needs_takeover", reason: "wait", error: null, state: {} } });
    await expect.poll(async () => (await h.client.call("runs.get", { params: { id: r2.id } })).status).toBe("needs_takeover");
    await h.runs.claim(r2.id, "alex", "web");
    h.advance(7_000);
    await h.runs.stop(r2.id);
    const stopped = await h.client.call("runs.get", { params: { id: r2.id } });
    expect(must(stopped.stats).spans.at(-1)).toMatchObject({ kind: "controlled", outcome: "stopped" });
    expect(must(stopped.stats).spans.every((s) => s.endedAt !== null)).toBe(true);

    // 3. Browser gone while controlled -> parked
    const r3 = await h.client.call("runs.start", { body: { automation: "upload-listing", profile: "acct-a", input: {} } });
    proc(2).emit({ type: "tab", targetId: "T3" });
    h.advance(2_000);
    proc(2).emit({ type: "end", ending: { status: "needs_takeover", reason: "wait", error: null, state: {} } });
    await expect.poll(async () => (await h.client.call("runs.get", { params: { id: r3.id } })).status).toBe("needs_takeover");
    await h.runs.claim(r3.id, "agent-1", "cli");
    h.advance(4_000);
    await h.browsers.close("acct-a", { force: true });
    await expect.poll(async () => (await h.client.call("runs.get", { params: { id: r3.id } })).status).toBe("parked");
    const gone = await h.client.call("runs.get", { params: { id: r3.id } });
    expect(must(gone.stats).spans.at(-1)).toMatchObject({ kind: "controlled", outcome: "parked" });

    // 4. Rest and wake (early wake via resume, then done)
    const r4 = await h.client.call("runs.start", { body: { automation: "upload-listing", profile: "acct-a", input: {} } });
    h.advance(6_000);
    proc(3).emit({ type: "end", ending: { status: "resting", restMs: 60_000, state: {} } });
    await expect.poll(async () => (await h.client.call("runs.get", { params: { id: r4.id } })).status).toBe("resting");
    h.advance(30_000);
    await h.runs.resume(r4.id, {});
    await expect.poll(async () => (await h.client.call("runs.get", { params: { id: r4.id } })).status).toBe("running");
    h.advance(4_000);
    proc(4).emit({ type: "end", ending: { status: "done", result: null, state: {} } });
    await expect.poll(async () => (await h.client.call("runs.get", { params: { id: r4.id } })).status).toBe("done");
    const rested = await h.client.call("runs.get", { params: { id: r4.id } });
    const restedStats = must(rested.stats);
    expect(restedStats.spans.map((s) => s.kind)).toEqual(["running", "resting", "running"]);
    expect(restedStats.totals).toEqual({ runningMs: 10_000, waitingMs: 0, controlledMs: 0, restingMs: 30_000 });
    expect(totalSpanMs(restedStats)).toBe(runDurationMs(rested));
  });

  it("closes open running spans at last_seen_at after a crash and at stop time after a clean stop", async () => {
    // Crash (hard stop): running span ends at last step's time, never at server restart time.
    const crashed = await h.client.call("runs.start", { body: { automation: "upload-listing", profile: "acct-a", input: {} } });
    const p0 = proc(0);
    h.advance(10_000);
    p0.emit({ type: "started", step: "open", itemIndex: 0, itemsTotal: 1 });
    await expect.poll(async () => (await h.client.call("runs.get", { params: { id: crashed.id } })).step).toBe("open");
    const lastKnown = new Date("2026-11-22T10:00:10.000Z").toISOString();

    // Server is down for 1 hour, then restarts and recovers.
    h.advance(60 * 60_000);
    await h.runs.recover();
    const afterCrash = await h.client.call("runs.get", { params: { id: crashed.id } });
    expect(must(afterCrash.stats).spans[0]).toMatchObject({
      kind: "running",
      startedAt: "2026-11-22T10:00:00.000Z",
      endedAt: lastKnown,
    });
    // The recovered run re-launched, so a second running span is now open.
    expect(must(afterCrash.stats).spans[1]).toMatchObject({ kind: "running", endedAt: null });

    // Clean stop: onCleanStop closes the open running span at the stop timestamp.
    h.advance(15_000);
    const cleanStopTime = new Date("2026-11-22T11:00:15.000Z").toISOString();
    await h.stats.onCleanStop(cleanStopTime);
    const afterCleanStop = await h.client.call("runs.get", { params: { id: crashed.id } });
    expect(must(afterCleanStop.stats).spans[1]).toMatchObject({ kind: "running", endedAt: cleanStopTime });
  });

  it("counts single and batch page commands and page text characters without storing text", async () => {
    const started = await h.client.call("runs.start", { body: { automation: "upload-listing", profile: "acct-a", input: {} } });
    const p0 = proc(0);
    p0.emit({ type: "tab", targetId: "T1" });
    p0.emit({ type: "end", ending: { status: "needs_takeover", reason: "need help", error: null, state: {} } });
    await expect.poll(async () => (await h.client.call("runs.get", { params: { id: started.id } })).status).toBe("needs_takeover");
    const { claimId } = await h.runs.claim(started.id, "agent-1", "cli");

    // Drive the kept page-tool process for a single snapshot + a 3-step batch where step 3 fails.
    const singlePromise = h.runs.page(started.id, claimId, { kind: "snapshot" });
    await expect.poll(() => h.runProcesses.runs.length).toBe(2);
    const tool = proc(1);
    const nextToolCmd = async (index: number) => {
      await expect.poll(() => tool.sent.filter((m) => m.type === "tool").length).toBeGreaterThan(index);
      return must(tool.sent.filter((m): m is Extract<ToRunner, { type: "tool" }> => m.type === "tool")[index], "tool cmd");
    };
    const c0 = await nextToolCmd(0);
    tool.emit({
      type: "tool_done",
      id: c0.id,
      result: { url: "https://app.example.com", title: "Home", text: "Hello page!", file: null },
    });
    await singlePromise;

    // A `changes` snapshot with `view: "usable"` and `within`: counts as snapshot with its shortened output length.
    const changesPromise = h.runs.page(started.id, claimId, { kind: "snapshot", view: "usable", changes: true, within: "main" });
    const cChanges = await nextToolCmd(1);
    tool.emit({
      type: "tool_done",
      id: cChanges.id,
      result: { url: "https://app.example.com", title: "Home", text: "+ button Next", file: null },
    });
    await changesPromise;

    const batchPromise = h.runs.page(started.id, claimId, {
      kind: "batch",
      commands: [
        { kind: "click", target: { text: "Next" } },
        { kind: "snapshot", view: "usable" },
        { kind: "fill", target: { label: "Title" }, value: "Secret value" },
      ],
    });
    const c1 = await nextToolCmd(2);
    tool.emit({
      type: "tool_done",
      id: c1.id,
      result: { url: "https://app.example.com", title: "Home", text: null, file: null },
    });
    const c2 = await nextToolCmd(3);
    tool.emit({
      type: "tool_done",
      id: c2.id,
      result: { url: "https://app.example.com", title: "Home", text: "Hello page!", file: null },
    });
    const c3 = await nextToolCmd(4);
    tool.emit({ type: "tool_failed", id: c3.id, error: "not found" });
    await batchPromise;

    const run = await h.client.call("runs.get", { params: { id: started.id } });
    expect(must(run.stats).counts.pageCommands).toEqual({ snapshot: 3, click: 1 });
    expect(must(run.stats).counts.pageTextChars).toBe("Hello page!".length * 2 + "+ button Next".length);
  });

  it("never fails a run when recording throws, and cascades deletion when a run is deleted", async () => {
    const errors: string[] = [];
    const h2 = await apiHarness({ onError: (ctx) => errors.push(ctx) });
    try {
      await h2.client.call("groups.create", { body: { name: "team" } });
      await h2.client.call("profiles.create", { body: { name: "acct-a", group: "team" } });
      const file2 = join(h2.dir, "upload-listing.ts");
      await writeFile(file2, "// stand-in\n");
      h2.runProcesses.infos.set(file2, sampleInfo("upload-listing"));
      await h2.client.call("automations.add", { body: { path: file2 } });

      // Sabotage stats.transition so recording throws on every transition.
      const origTransition = h2.repos.stats.transition;
      h2.repos.stats.transition = async () => {
        throw new Error("disk full");
      };
      const started = await h2.client.call("runs.start", { body: { automation: "upload-listing", profile: "acct-a", input: {} } });
      must(h2.runProcesses.runs[0]).emit({ type: "end", ending: { status: "done", result: { ok: true }, state: {} } });
      await expect.poll(async () => (await h2.client.call("runs.get", { params: { id: started.id } })).status).toBe("done");
      expect(errors.some((e) => e.includes("recording run statistics"))).toBe(true);

      // Restore and verify cascade delete on a normal run.
      h2.repos.stats.transition = origTransition;
      const r2 = await h2.client.call("runs.start", { body: { automation: "upload-listing", profile: "acct-a", input: {} } });
      must(h2.runProcesses.runs[1]).emit({ type: "end", ending: { status: "done", result: null, state: {} } });
      await expect.poll(async () => (await h2.client.call("runs.get", { params: { id: r2.id } })).status).toBe("done");
      expect(await h2.repos.stats.get(r2.id)).not.toBeNull();
      await h2.repos.runs.delete(r2.id);
      expect(await h2.repos.stats.get(r2.id)).toBeNull();
    } finally {
      await h2.cleanup();
    }
  });
});

describe("stats.automations", () => {
  it("computes median for odd and even counts, handles no runs, and excludes manual runs", async () => {
    expect(medianMs([])).toBeNull();
    expect(medianMs([3000, 1000, 2000])).toBe(2000);
    expect(medianMs([4000, 1000, 3000, 2000])).toBe(2500);

    // No runs yet (within default 14-day retention)
    const empty = await h.client.call("stats.automations", { query: { days: 14 } });
    expect(empty.automations).toEqual([
      expect.objectContaining({
        automation: "upload-listing",
        limited: false,
        recorded: 0,
        unrecorded: 0,
        finished: 0,
        withoutHelp: 0,
        byPerson: 0,
        byAgent: 0,
        parked: 0,
        failed: 0,
        medianDurationMs: null,
        waitingMs: 0,
      }),
    ]);

    // A manual run must not appear in stats.automations
    const manual = await h.client.call("runs.manual", { body: { profile: "acct-a" } });
    proc(0).emit({ type: "end", ending: { status: "done", result: null, state: {} } });
    await expect.poll(async () => (await h.client.call("runs.get", { params: { id: manual.id } })).status).toBe("done");
    const afterManual = await h.client.call("stats.automations");
    expect(afterManual.automations.map((a) => a.automation)).toEqual(["upload-listing"]);

    // 3 finished runs with durations 10s, 30s, 20s -> median 20s; then 4th with 40s -> median 25s
    const durations = [10_000, 30_000, 20_000, 40_000];
    for (let i = 0; i < durations.length; i++) {
      const r = await h.client.call("runs.start", { body: { automation: "upload-listing", profile: "acct-a", input: {} } });
      h.advance(must(durations[i]));
      proc(i + 1).emit({ type: "end", ending: { status: "done", result: null, state: {} } });
      await expect.poll(async () => (await h.client.call("runs.get", { params: { id: r.id } })).status).toBe("done");
      if (i === 2) {
        const odd = await h.client.call("stats.automations", { query: { automation: "upload-listing" } });
        expect(must(odd.automations[0]).medianDurationMs).toBe(20_000);
        expect(must(odd.automations[0]).withoutHelp).toBe(3);
      }
    }
    const even = await h.client.call("stats.automations", { query: { automation: "upload-listing" } });
    expect(must(even.automations[0]).medianDurationMs).toBe(25_000);
    expect(must(even.automations[0]).finished).toBe(4);
  });

  it("distinguishes retention limit, older unrecorded runs, and mixed recorded/unrecorded runs via since and limited", async () => {
    const profile = must(await h.repos.profiles.byName("acct-a"), "acct-a");
    // Insert an older unrecorded run (no row in run_stats) 5 days ago
    await h.repos.runs.insert({
      id: "r_old",
      automation: "upload-listing",
      automationPath: "/automations/upload-listing.ts",
      profileId: profile.id,
      profile: "acct-a",
      status: "done",
      input: {},
      state: null,
      position: null,
      currentStep: null,
      itemIndex: null,
      itemsTotal: null,
      reason: null,
      error: null,
      result: null,
      targetId: null,
      createdAt: "2026-11-17T10:00:00.000Z",
      startedAt: "2026-11-17T10:00:00.000Z",
      endedAt: "2026-11-17T10:01:00.000Z",
      controller: null,
      waitingSince: null,
      controlRequest: null,
      hooks: null,
      priority: 0,
      notBefore: null,
      sites: [],
      pace: "normal",
      handoverAtEnd: false,
      atEnd: false,
      requestKey: null,
    });

    // Older run returns stats: null
    expect((await h.client.call("runs.get", { params: { id: "r_old" } })).stats).toBeNull();

    // Set retentionDays to 30 so 30-day window isn't clamped by retention yet
    await h.client.call("settings.patch", { body: { set: { retentionDays: 30 } } });

    // Only unrecorded runs in window: recorded=0, unrecorded=1, limited=false
    const onlyOld = await h.client.call("stats.automations", { query: { days: 30 } });
    expect(onlyOld.automations[0]).toMatchObject({ recorded: 0, unrecorded: 1, finished: 0, limited: false });

    // Now add a recorded run today -> since clamps to first recorded run, limited=true
    const rNew = await h.client.call("runs.start", { body: { automation: "upload-listing", profile: "acct-a", input: {} } });
    h.advance(5_000);
    proc(0).emit({ type: "end", ending: { status: "done", result: null, state: {} } });
    await expect.poll(async () => (await h.client.call("runs.get", { params: { id: rNew.id } })).status).toBe("done");
    const mixed = await h.client.call("stats.automations", { query: { days: 30 } });
    expect(mixed.automations[0]).toMatchObject({
      recorded: 1,
      unrecorded: 1,
      finished: 1,
      limited: true,
      since: rNew.createdAt,
    });

    // When days > retentionDays, since is clamped by retentionDays (limited: true)
    await h.client.call("settings.patch", { body: { set: { retentionDays: 7 } } });
    const clamped = await h.client.call("stats.automations", { query: { days: 60 } });
    expect(clamped.retentionDays).toBe(7);
    expect(must(clamped.automations[0]).limited).toBe(true);
  });
});
