import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { ApiError, type Client, PageCommand } from "@baton/shared";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { type ApiHarness, apiHarness } from "../testing/api-harness.ts";
import { type FakeRun, sampleInfo } from "../testing/fake-runs.ts";
import type { ToRunner } from "./protocol.ts";

let h: ApiHarness;
let api: Client;

async function setUp(options?: Parameters<typeof apiHarness>[0]) {
  h = await apiHarness(options);
  api = h.client;
  const file = join(h.dir, "upload-listing.ts");
  await writeFile(file, "// stand-in\n");
  h.runProcesses.infos.set(file, sampleInfo("upload-listing"));
  await api.call("groups.create", { body: { name: "team" } });
  await api.call("profiles.create", { body: { name: "acct-a", group: "team" } });
  await api.call("automations.add", { body: { path: file } });
}

beforeEach(() => setUp());
afterEach(() => h.cleanup());

const proc = (i: number): FakeRun => {
  const r = h.runProcesses.runs[i];
  if (!r) throw new Error(`no run process #${i}`);
  return r;
};
const toolMsgs = (r: FakeRun) => r.sent.filter((m): m is Extract<ToRunner, { type: "tool" }> => m.type === "tool");
const toolMsg = (r: FakeRun, i: number) => {
  const m = toolMsgs(r)[i];
  if (!m) throw new Error(`expected tool message #${i}`);
  return m;
};
const okResult = (text: string | null = null) => ({
  url: "https://app.example.com/listings/new",
  title: "New listing",
  text,
  file: null,
});

async function claimed(): Promise<{ id: string; claimId: string }> {
  const run = await api.call("runs.start", { body: { automation: "upload-listing", profile: "acct-a", input: {} } });
  const p = proc(0);
  p.emit({ type: "tab", targetId: "T1" });
  p.emit({ type: "started", step: "submit", itemIndex: 0, itemsTotal: null });
  p.emit({ type: "end", ending: { status: "needs_takeover", reason: "stuck", error: null, state: {} } });
  p.exit(0);
  await expect.poll(async () => (await api.call("runs.get", { params: { id: run.id } })).status).toBe("needs_takeover");
  const { claimId } = await api.call("runs.claim", { params: { id: run.id }, body: { as: "my-agent" } });
  return { id: run.id, claimId };
}

/** Sends a page command and answers it on the expected tool process index. */
async function runPage(id: string, claimId: string, command: PageCommand, procIndex = 1, text: string | null = "ok") {
  const existing = h.runProcesses.runs[procIndex];
  const before = existing ? toolMsgs(existing).length : 0;
  const pending = api.call("runs.page", { params: { id }, body: { claim: claimId, command } });
  await expect
    .poll(() => {
      const p = h.runProcesses.runs[procIndex];
      return p ? toolMsgs(p).length : 0;
    })
    .toBe(before + 1);
  const tool = proc(procIndex);
  const cmd = toolMsgs(tool).at(-1);
  if (!cmd) throw new Error("expected tool message");
  tool.emit({ type: "tool_done", id: cmd.id, result: okResult(text) });
  return { result: await pending, tool, cmd };
}

describe("kept page-tool process per claim", () => {
  it("reuses one process across several commands in order, and keeps it after a failed command", async () => {
    const { id, claimId } = await claimed();
    const { tool } = await runPage(id, claimId, { kind: "snapshot" }, 1, "first");
    expect(tool.sent[0]).toMatchObject({ type: "tool_open", runId: id, targetId: "T1" });

    // Second command reuses the exact same process.
    const second = await runPage(id, claimId, { kind: "snapshot" }, 1, "second");
    expect(second.result.text).toBe("second");
    expect(h.runProcesses.runs).toHaveLength(2);

    // A failed command leaves the process alive for the next one.
    const failing = api
      .call("runs.page", { params: { id }, body: { claim: claimId, command: { kind: "click", target: { text: "Nope" } } } })
      .catch((e: unknown) => e);
    await expect.poll(() => toolMsgs(tool).length).toBe(3);
    const failedCmd = toolMsgs(tool).at(-1);
    if (!failedCmd) throw new Error("expected tool message");
    tool.emit({ type: "tool_failed", id: failedCmd.id, error: "not found" });
    expect(await failing).toMatchObject({ code: "page_failed", message: "not found" });
    expect(tool.killed).toBe(false);

    const afterFail = await runPage(id, claimId, { kind: "snapshot" }, 1, "still-alive");
    expect(afterFail.result.text).toBe("still-alive");
    expect(h.runProcesses.runs).toHaveLength(2);
  });

  it("runs concurrent commands on one run one at a time on the same process", async () => {
    const { id, claimId } = await claimed();
    const first = api.call("runs.page", { params: { id }, body: { claim: claimId, command: { kind: "snapshot" } } });
    const second = api.call("runs.page", {
      params: { id },
      body: { claim: claimId, command: { kind: "goto", url: "https://app.example.com" } },
    });

    await expect.poll(() => h.runProcesses.runs.length).toBe(2);
    const tool = proc(1);
    await expect.poll(() => toolMsgs(tool).length).toBe(1);
    // Second command is queued, not sent yet.
    await new Promise((r) => setTimeout(r, 20));
    expect(toolMsgs(tool)).toHaveLength(1);

    const firstCmd = toolMsgs(tool)[0];
    if (!firstCmd) throw new Error("expected first tool command");
    tool.emit({ type: "tool_done", id: firstCmd.id, result: okResult("one") });
    expect((await first).text).toBe("one");

    await expect.poll(() => toolMsgs(tool).length).toBe(2);
    const secondCmd = toolMsgs(tool)[1];
    if (!secondCmd) throw new Error("expected second tool command");
    tool.emit({ type: "tool_done", id: secondCmd.id, result: okResult("two") });
    expect((await second).text).toBe("two");
    expect(h.runProcesses.runs).toHaveLength(2);
  });

  it("ends the process when the claim is released, and starts a new one for the next claim", async () => {
    const { id, claimId } = await claimed();
    const { tool } = await runPage(id, claimId, { kind: "snapshot" });
    await api.call("runs.release", { params: { id }, body: { claim: claimId } });
    expect(tool.sent.at(-1)).toEqual({ type: "stop" });
    tool.exit(0);

    const next = await api.call("runs.claim", { params: { id }, body: { as: "other" } });
    await runPage(id, next.claimId, { kind: "snapshot" }, 2, "fresh");
    expect(h.runProcesses.runs).toHaveLength(3);
  });

  it("ends the process when the claim expires", async () => {
    await api.call("settings.patch", { body: { set: { claimIdleMin: 10 } } });
    const { id, claimId } = await claimed();
    const { tool } = await runPage(id, claimId, { kind: "snapshot" });
    h.advance(11 * 60_000);
    await h.runs.tick();
    expect(tool.sent.at(-1)).toEqual({ type: "stop" });
  });

  it("ends the process when someone else claims after expiry (even before tick)", async () => {
    await api.call("settings.patch", { body: { set: { claimIdleMin: 10 } } });
    const { id, claimId } = await claimed();
    const { tool } = await runPage(id, claimId, { kind: "snapshot" });
    h.advance(11 * 60_000);
    const next = await api.call("runs.claim", { params: { id }, body: { as: "other" } });
    expect(tool.sent.at(-1)).toEqual({ type: "stop" });
    tool.exit(0);
    await runPage(id, next.claimId, { kind: "snapshot" }, 2, "fresh");
    expect(h.runProcesses.runs).toHaveLength(3);
  });

  it("ends the process when the run is parked, stopped, its browser closes, or the server stops", async () => {
    // Parked
    {
      const { id, claimId } = await claimed();
      const { tool } = await runPage(id, claimId, { kind: "snapshot" });
      await api.call("runs.park", { params: { id }, body: { claim: claimId } });
      expect(tool.sent.at(-1)).toEqual({ type: "stop" });
      tool.exit(0);
    }
    // Stopped
    {
      await h.cleanup();
      await setUp();
      const { id, claimId } = await claimed();
      const { tool } = await runPage(id, claimId, { kind: "snapshot" });
      await api.call("runs.stop", { params: { id } });
      expect(tool.sent.at(-1)).toEqual({ type: "stop" });
      tool.exit(0);
    }
    // Browser closed
    {
      await h.cleanup();
      await setUp();
      const { id, claimId } = await claimed();
      const { tool } = await runPage(id, claimId, { kind: "snapshot" });
      await h.browsers.close("acct-a", { force: true });
      await expect.poll(() => tool.sent.at(-1)).toEqual({ type: "stop" });
      tool.exit(0);
      await expect.poll(async () => (await api.call("runs.get", { params: { id } })).status).toBe("parked");
    }
    // Server stops (detachAll kills active AND already-closing processes)
    {
      await h.cleanup();
      await setUp({ pageCloseGraceMs: 500 });
      const { id, claimId } = await claimed();
      const { tool } = await runPage(id, claimId, { kind: "snapshot" });
      h.runs.detachAll();
      expect(tool.killed).toBe(true);
    }
    {
      await h.cleanup();
      await setUp({ pageCloseGraceMs: 500 });
      const { id, claimId } = await claimed();
      const { tool } = await runPage(id, claimId, { kind: "snapshot" });
      // Release puts the process into closing state; detachAll must still kill it.
      await api.call("runs.release", { params: { id }, body: { claim: claimId } });
      expect(tool.killed).toBe(false);
      h.runs.detachAll();
      expect(tool.killed).toBe(true);
    }
  });

  it("waits on resume until the page-tool process has exited before starting the run", async () => {
    await h.cleanup();
    await setUp({ pageCloseGraceMs: 500 });
    const { id, claimId } = await claimed();
    const { tool } = await runPage(id, claimId, { kind: "snapshot" });

    const resuming = api.call("runs.resume", { params: { id }, body: { claim: claimId } });
    await expect.poll(() => tool.sent.at(-1)).toEqual({ type: "stop" });
    // Run process must NOT have started yet while the page-tool process is still closing!
    await new Promise((r) => setTimeout(r, 40));
    expect(h.runProcesses.runs).toHaveLength(2);

    tool.exit(0);
    const resumed = await resuming;
    expect(resumed.status).toBe("running");
    expect(h.runProcesses.runs).toHaveLength(3);
    expect(proc(2).sent[0]).toMatchObject({ type: "start", targetId: "T1" });
  });

  it("kills a stuck page-tool process after the grace period on resume, then starts the run", async () => {
    await h.cleanup();
    await setUp({ pageCloseGraceMs: 40 });
    const { id, claimId } = await claimed();
    const { tool } = await runPage(id, claimId, { kind: "snapshot" });

    const resumed = await api.call("runs.resume", { params: { id }, body: { claim: claimId } });
    expect(tool.sent.at(-1)).toEqual({ type: "stop" });
    expect(tool.killed).toBe(true);
    expect(resumed.status).toBe("running");
    expect(h.runProcesses.runs).toHaveLength(3);
  });

  it("still waits on resume if release just started closing the page-tool process", async () => {
    await h.cleanup();
    await setUp({ pageCloseGraceMs: 500 });
    const { id, claimId } = await claimed();
    const { tool } = await runPage(id, claimId, { kind: "snapshot" });

    // Release kicks off closing without waiting; resume immediately after must still wait for exit.
    await api.call("runs.release", { params: { id }, body: { claim: claimId } });
    expect(tool.sent.at(-1)).toEqual({ type: "stop" });
    const resuming = api.call("runs.resume", { params: { id }, body: {} });
    await new Promise((r) => setTimeout(r, 40));
    expect(h.runProcesses.runs).toHaveLength(2);

    tool.exit(0);
    await resuming;
    expect(h.runProcesses.runs).toHaveLength(3);
  });

  it("kills the process on command timeout, and the next command starts a fresh one", async () => {
    await h.cleanup();
    await setUp({ pageTimeoutMs: 150 });
    const { id, claimId } = await claimed();

    const hung = api
      .call("runs.page", { params: { id }, body: { claim: claimId, command: { kind: "eval", code: "while(true){}" } } })
      .catch((e: unknown) => e);
    const err = await hung;
    expect(err).toBeInstanceOf(ApiError);
    expect(err).toMatchObject({ code: "page_failed", message: expect.stringMatching(/took longer than/) });
    expect(proc(1).killed).toBe(true);

    // Next command works on a fresh process.
    const next = await runPage(id, claimId, { kind: "snapshot" }, 2, "recovered");
    expect(next.result.text).toBe("recovered");
    expect(h.runProcesses.runs).toHaveLength(3);
  });

  it("recovers after a process crash mid-command or while idle", async () => {
    const { id, claimId } = await claimed();
    const pending = api
      .call("runs.page", { params: { id }, body: { claim: claimId, command: { kind: "snapshot" } } })
      .catch((e: unknown) => e);
    await expect.poll(() => h.runProcesses.runs.length).toBe(2);
    proc(1).exit(1);
    expect(await pending).toMatchObject({ code: "internal", message: expect.stringMatching(/exit code 1/) });

    // Next command works on a new process.
    const second = await runPage(id, claimId, { kind: "snapshot" }, 2, "after-crash");
    expect(second.result.text).toBe("after-crash");

    // Process exits while idle (e.g. tab closed by hand) -> next command starts a new process.
    proc(2).exit(0);
    const third = await runPage(id, claimId, { kind: "snapshot" }, 3, "after-idle-exit");
    expect(third.result.text).toBe("after-idle-exit");
  });

  it("starts a fresh process for a second action so edits to the automation take effect", async () => {
    const { id, claimId } = await claimed();
    const { tool: first } = await runPage(id, claimId, { kind: "action", name: "discard-draft" }, 1, null);
    // Regular commands still reuse process #1.
    await runPage(id, claimId, { kind: "snapshot" }, 1, "still-same");
    expect(h.runProcesses.runs).toHaveLength(2);

    // A second action closes process #1 and runs on a fresh process #2.
    const secondAction = api.call("runs.page", {
      params: { id },
      body: { claim: claimId, command: { kind: "action", name: "discard-draft" } },
    });
    await expect.poll(() => first.sent.at(-1)).toEqual({ type: "stop" });
    first.exit(0);
    await expect.poll(() => h.runProcesses.runs.length).toBe(3);
    const second = proc(2);
    await expect.poll(() => toolMsgs(second).length).toBe(1);
    second.emit({ type: "tool_done", id: toolMsg(second, 0).id, result: okResult(null) });
    await secondAction;
  });

  it("closes an idle process after pageIdleMs, and the next command starts a new one", async () => {
    await h.cleanup();
    await setUp({ pageIdleMs: 40 });
    const { id, claimId } = await claimed();
    const { tool } = await runPage(id, claimId, { kind: "snapshot" });
    await expect.poll(() => tool.sent.at(-1)).toEqual({ type: "stop" });
    tool.exit(0);

    const next = await runPage(id, claimId, { kind: "snapshot" }, 2, "after-idle");
    expect(next.result.text).toBe("after-idle");
    expect(h.runProcesses.runs).toHaveLength(3);
  });
});

describe("batch page commands", () => {
  it("validates batch bounds and forbids eval, action, and nested batch", () => {
    expect(PageCommand.safeParse({ kind: "batch", commands: [] }).success).toBe(false);
    expect(PageCommand.safeParse({ kind: "batch", commands: Array(21).fill({ kind: "snapshot" }) }).success).toBe(false);
    expect(PageCommand.safeParse({ kind: "batch", commands: [{ kind: "eval", code: "return 1" }] }).success).toBe(false);
    expect(PageCommand.safeParse({ kind: "batch", commands: [{ kind: "action", name: "a" }] }).success).toBe(false);
    expect(PageCommand.safeParse({ kind: "batch", commands: [{ kind: "batch", commands: [{ kind: "snapshot" }] }] }).success).toBe(false);
    expect(PageCommand.safeParse({ kind: "batch", commands: [{ kind: "snapshot" }] }).success).toBe(true);
  });

  it("runs commands in order on one process and returns the text of the last snapshot", async () => {
    const { id, claimId } = await claimed();
    const pending = api.call("runs.page", {
      params: { id },
      body: {
        claim: claimId,
        command: {
          kind: "batch",
          commands: [{ kind: "snapshot" }, { kind: "click", target: { role: "button", name: "Next" } }, { kind: "snapshot" }],
        },
      },
    });

    await expect.poll(() => h.runProcesses.runs.length).toBe(2);
    const tool = proc(1);

    await expect.poll(() => toolMsgs(tool).length).toBe(1);
    tool.emit({ type: "tool_done", id: toolMsg(tool, 0).id, result: okResult("first snap") });

    await expect.poll(() => toolMsgs(tool).length).toBe(2);
    tool.emit({ type: "tool_done", id: toolMsg(tool, 1).id, result: okResult(null) });

    await expect.poll(() => toolMsgs(tool).length).toBe(3);
    tool.emit({ type: "tool_done", id: toolMsg(tool, 2).id, result: okResult("second snap") });

    const res = await pending;
    expect(res).toMatchObject({
      text: "second snap",
      batch: { done: 3, failed: null },
    });
    expect(h.runProcesses.runs).toHaveLength(2);
    // Only the last snapshot in the batch was shown to the caller, so only its id is acked.
    const acks = tool.sent.filter((m): m is Extract<ToRunner, { type: "tool_ack" }> => m.type === "tool_ack");
    expect(acks).toEqual([{ type: "tool_ack", id: toolMsg(tool, 2).id }]);
  });

  it("stops at the first failing command and returns done count, error, and last snapshot text", async () => {
    const { id, claimId } = await claimed();
    const pending = api.call("runs.page", {
      params: { id },
      body: {
        claim: claimId,
        command: {
          kind: "batch",
          commands: [{ kind: "snapshot" }, { kind: "click", target: { role: "button", name: "Missing" } }, { kind: "snapshot" }],
        },
      },
    });

    await expect.poll(() => h.runProcesses.runs.length).toBe(2);
    const tool = proc(1);

    await expect.poll(() => toolMsgs(tool).length).toBe(1);
    tool.emit({ type: "tool_done", id: toolMsg(tool, 0).id, result: okResult("before fail") });

    await expect.poll(() => toolMsgs(tool).length).toBe(2);
    tool.emit({ type: "tool_failed", id: toolMsg(tool, 1).id, error: "not found" });

    const res = await pending;
    expect(res).toMatchObject({
      text: "before fail",
      batch: { done: 1, failed: { index: 1, error: "not found" } },
    });
    // Third command was never sent.
    expect(toolMsgs(tool)).toHaveLength(2);
  });

  it("re-checks control before each command and stops if control was taken or released in between", async () => {
    // Releasing tells the page process to stop. The fake one must not be killed for being slow about it (50 ms in this
    // harness) before the test has answered command 0: on a busy machine the claim in between takes longer than that.
    await h.cleanup();
    await setUp({ pageCloseGraceMs: 60_000 });
    const { id, claimId } = await claimed();
    const pending = api.call("runs.page", {
      params: { id },
      body: {
        claim: claimId,
        command: {
          kind: "batch",
          commands: [{ kind: "snapshot" }, { kind: "click", target: { role: "button", name: "Save" } }],
        },
      },
    });

    await expect.poll(() => h.runProcesses.runs.length).toBe(2);
    const tool = proc(1);
    await expect.poll(() => toolMsgs(tool).length).toBe(1);
    // While command 0 is in flight, release control (simulating handover / person taking over).
    await api.call("runs.release", { params: { id }, body: { claim: claimId } });
    await api.call("runs.claim", { params: { id }, body: { as: "Sam" } });
    // Now command 0 finishes; command 1 must NOT run because Sam controls the run now.
    tool.emit({ type: "tool_done", id: toolMsg(tool, 0).id, result: okResult("snap 0") });

    const res = await pending;
    expect(res).toMatchObject({
      text: "snap 0",
      batch: { done: 1, failed: { index: 1, error: expect.stringMatching(/controlled by Sam/) } },
    });
    expect(toolMsgs(tool)).toHaveLength(1);
  });

  it("enforces one time limit for the whole batch and reports what already ran", async () => {
    await h.cleanup();
    await setUp({ pageTimeoutMs: 300 });
    const { id, claimId } = await claimed();
    const pending = api.call("runs.page", {
      params: { id },
      body: {
        claim: claimId,
        command: {
          kind: "batch",
          commands: [{ kind: "snapshot" }, { kind: "snapshot" }],
        },
      },
    });

    await expect.poll(() => h.runProcesses.runs.length).toBe(2);
    const tool = proc(1);
    await expect.poll(() => toolMsgs(tool).length).toBe(1);
    // First command takes ~100ms, second command hangs past the remaining ~200ms of the 300ms budget.
    await new Promise((r) => setTimeout(r, 100));
    tool.emit({ type: "tool_done", id: toolMsg(tool, 0).id, result: okResult("one") });

    const res = await pending;
    expect(res).toMatchObject({
      text: "one",
      batch: { done: 1, failed: { index: 1, error: expect.stringMatching(/took longer than/) } },
    });
    expect(tool.killed).toBe(true);
  });
});
