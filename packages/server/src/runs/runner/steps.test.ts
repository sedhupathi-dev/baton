import { type Automation, defineAutomation, isAutomation, ms } from "@baton/sdk";
import { describe, expect, it } from "vitest";
import { z } from "zod";
import { abortableWait, type ControlRequest, Handover, type NetworkDeps, type Position, runSteps, type StepMachineDeps } from "./steps.ts";

type Recorded = { started: string[]; checkpoints: { position: Position; state: unknown }[]; logs: string[] };

/** As the runner gets it: an unknown module export, checked by the mark (types are erased at that point). */
function loaded(value: unknown): Automation {
  if (!isAutomation(value)) throw new Error("not an automation");
  return value;
}

function machine(definition: unknown, overrides: Partial<StepMachineDeps> = {}) {
  const rec: Recorded = { started: [], checkpoints: [], logs: [] };
  const controller = new AbortController();
  const deps: StepMachineDeps = {
    automation: loaded(definition),
    input: {},
    savedState: null,
    position: null,
    unfinishedStep: null,
    browserContext: () => ({
      page: {} as never,
      context: {} as never,
      run: { id: "r1", profile: "acct-a" },
      screenshot: async () => {},
      wait: (d) => abortableWait(d, controller.signal),
      pace: "normal",
      type: async () => {},
      pause: async () => {},
      log: { info: (m) => rec.logs.push(m), warn: (m) => rec.logs.push(m), error: (m) => rec.logs.push(m) },
      secret: async (name) => {
        throw new Error(`secret "${name}" not stubbed`);
      },
    }),
    report: {
      started: async (step, itemIndex) => {
        rec.started.push(`${step}#${itemIndex}`);
      },
      checkpoint: async (position, state) => {
        rec.checkpoints.push({ position, state: structuredClone(state) });
      },
      log: (_level, message) => rec.logs.push(message),
    },
    signal: controller.signal,
    ...overrides,
  };
  return { rec, controller, run: () => runSteps(deps) };
}

const listing = defineAutomation({
  name: "upload-listing",
  input: z.object({ titles: z.array(z.string()) }),
  state: z.object({ uploaded: z.array(z.string()).default([]) }),
  items: (input) => input.titles,
  start: "open",
  steps: {
    open: async () => "submit",
    submit: {
      once: true,
      run: async ({ item, state }) => {
        state.uploaded.push(item);
        return "done";
      },
    },
  },
  result: (state) => state.uploaded.length,
});

describe("the step machine", () => {
  it("runs the steps once per item and checkpoints after each", async () => {
    const { rec, run } = machine(listing, { input: { titles: ["a", "b"] } });
    expect(await run()).toEqual({ status: "done", result: 2, state: { uploaded: ["a", "b"] } });
    expect(rec.started).toEqual(["open#0", "submit#0", "open#1", "submit#1"]);
    expect(rec.checkpoints.map((c) => c.position)).toEqual([
      { step: "submit", itemIndex: 0, restarts: 0 },
      { step: "open", itemIndex: 1, restarts: 0 },
      { step: "submit", itemIndex: 1, restarts: 0 },
      { step: "open", itemIndex: 2, restarts: 0 },
    ]);
    expect(rec.checkpoints[1]?.state).toEqual({ uploaded: ["a"] });
  });

  it("goes on from a saved position and state", async () => {
    const { rec, run } = machine(listing, {
      input: { titles: ["a", "b"] },
      savedState: { uploaded: ["a"] },
      position: { step: "open", itemIndex: 1, restarts: 0 },
    });
    expect(await run()).toMatchObject({ status: "done", result: 2 });
    expect(rec.started).toEqual(["open#1", "submit#1"]);
  });

  it("fails on invalid input without running a step", async () => {
    const { rec, run } = machine(listing, { input: { titles: "nope" } });
    expect(await run()).toMatchObject({ status: "failed", reason: expect.stringMatching(/^invalid input: titles/) });
    expect(rec.started).toEqual([]);
  });

  it("stops for a takeover on a thrown error, on handover, and on a step name that doesn't exist", async () => {
    const make = (run: () => Promise<never>) =>
      defineAutomation({ name: "x", input: z.object({}), start: "a", steps: { a: async () => "b", b: run } });
    const thrown = await machine(make(async () => Promise.reject(new Error("no such button")))).run();
    expect(thrown).toMatchObject({ status: "needs_takeover", reason: "b failed: no such button", step: "b" });
    expect(thrown.status === "needs_takeover" && thrown.error?.message).toBe("no such button");

    const handover = defineAutomation({
      name: "x",
      input: z.object({}),
      start: "a",
      steps: { a: async ({ handover }) => handover("OTP screen") },
    });
    expect(await machine(handover).run()).toMatchObject({ status: "needs_takeover", reason: "OTP screen", error: null, step: "a" });

    const wrong = defineAutomation({ name: "x", input: z.object({}), start: "a", steps: { a: async () => "zzz" as "a" } });
    expect(await machine({ ...wrong, steps: { a: async () => "zzz" } }).run()).toMatchObject({
      status: "needs_takeover",
      reason: 'a returned "zzz", which is not a step',
    });
  });

  it("starts an item over on restartOn or restartItem, up to the limit", async () => {
    let attempts = 0;
    const flaky = defineAutomation({
      name: "x",
      input: z.object({}),
      start: "open",
      restartLimit: 2,
      steps: {
        open: async () => "fill",
        fill: {
          restartOn: /form loaded broken/,
          run: async ({ restartItem }) => {
            attempts++;
            if (attempts === 1) throw new Error("the form loaded broken");
            if (attempts === 2) restartItem("try a fresh draft");
            return "done";
          },
        },
      },
    });
    const { rec, run } = machine(flaky);
    expect(await run()).toMatchObject({ status: "done" });
    expect(rec.started).toEqual(["open#0", "fill#0", "open#0", "fill#0", "open#0", "fill#0"]);

    attempts = 0;
    const once = machine({ ...flaky, restartLimit: 0 });
    expect(await once.run()).toMatchObject({
      status: "needs_takeover",
      reason: expect.stringMatching(/start the item over again \(limit 0\)/),
    });
  });

  it("checks the state against its schema after every step", async () => {
    const bad = defineAutomation({
      name: "x",
      input: z.object({}),
      state: z.object({ count: z.number().default(0) }),
      start: "a",
      steps: {
        a: async (ctx) => {
          (ctx.state as { count: unknown }).count = "many";
          return "done";
        },
      },
    });
    expect(await machine(bad).run()).toMatchObject({ status: "needs_takeover", reason: expect.stringMatching(/state doesn't match/) });
  });

  it("never runs an interrupted once step again by itself", async () => {
    const cut = { input: { titles: ["a"] }, position: { step: "submit", itemIndex: 0, restarts: 0 }, unfinishedStep: "submit" };
    const { rec, run } = machine(listing, cut);
    expect(await run()).toMatchObject({ status: "needs_takeover", reason: expect.stringMatching(/cut off inside submit/) });
    expect(rec.started).toEqual([]);
  });

  it("asks a once step's outcome after an interruption", async () => {
    const make = (happened: boolean) =>
      defineAutomation({
        name: "x",
        input: z.object({}),
        start: "submit",
        steps: {
          submit: { once: { outcome: async () => (happened ? "verify" : null) }, run: async () => "verify" },
          verify: async () => "done",
        },
      });
    const cut = { position: { step: "submit", itemIndex: 0, restarts: 0 }, unfinishedStep: "submit" };
    const yes = machine(make(true), cut);
    expect(await yes.run()).toMatchObject({ status: "done" });
    expect(yes.rec.started).toEqual(["verify#0"]);
    const no = machine(make(false), cut);
    expect(await no.run()).toMatchObject({ status: "done" });
    expect(no.rec.started).toEqual(["submit#0", "verify#0"]);
  });

  it("ends as stopped when the signal aborts, even inside a wait", async () => {
    const slow = defineAutomation({
      name: "x",
      input: z.object({}),
      start: "a",
      steps: {
        a: async ({ wait }) => {
          await wait(ms(60_000));
          return "done";
        },
      },
    });
    const { controller, run } = machine(slow);
    const ending = run();
    setTimeout(() => controller.abort(new Error("stopped")), 10);
    expect(await ending).toEqual({ status: "stopped" });
  });
});

describe("error text", () => {
  it("drops terminal colour codes from step errors", async () => {
    const coloured = defineAutomation({
      name: "x",
      input: z.object({}),
      start: "a",
      steps: { a: async () => Promise.reject(new Error("Timeout \u001b[2mwaiting for\u001b[22m Title")) },
    });
    expect(await machine(coloured).run()).toMatchObject({ reason: "a failed: Timeout waiting for Title" });
  });
});

describe("taking control from the script", () => {
  const three = defineAutomation({
    name: "x",
    input: z.object({ items: z.array(z.string()) }),
    items: (i) => i.items,
    start: "a",
    steps: { a: async () => "b", b: async () => "done" },
  });
  const control = (request: ControlRequest | null, now = new AbortController()) => ({ pending: () => request, now: now.signal });

  it("hands over after the current step, with nothing cut off", async () => {
    const { rec, run } = machine(three, { input: { items: ["x", "y"] }, control: control({ when: "step", by: "my-agent" }) });
    expect(await run()).toMatchObject({ status: "needs_takeover", reason: "handed to my-agent after a", step: null });
    expect(rec.started).toEqual(["a#0"]);
    expect(rec.checkpoints.at(-1)?.position).toEqual({ step: "b", itemIndex: 0, restarts: 0 });
  });

  it("hands over after the current item", async () => {
    const { rec, run } = machine(three, { input: { items: ["x", "y"] }, control: control({ when: "item", by: "my-agent" }) });
    expect(await run()).toMatchObject({ status: "needs_takeover", reason: "handed to my-agent after item 1", step: null });
    expect(rec.started).toEqual(["a#0", "b#0"]);
  });

  it("hands over at the end when the request comes at the last boundary, with the browser kept", async () => {
    // In the last step of the last item, "after this step" and "after this item" are the end.
    for (const when of ["step", "item", "end"] as const) {
      const { rec, run } = machine(three, {
        input: { items: ["x"] },
        position: { step: "b", itemIndex: 0, restarts: 0 },
        control: control({ when, by: "my-agent" }),
      });
      expect(await run()).toMatchObject({
        status: "needs_takeover",
        reason: "all done; handed to my-agent at the end",
        step: null,
        atEnd: true,
      });
      expect(rec.started).toEqual(["b#0"]);
    }
  });

  it("waits for the end when asked for it, past the other boundaries", async () => {
    const { rec, run } = machine(three, { input: { items: ["x", "y"] }, control: control({ when: "end", by: "my-agent" }) });
    expect(await run()).toMatchObject({ status: "needs_takeover", atEnd: true });
    expect(rec.started).toEqual(["a#0", "b#0", "a#1", "b#1"]);
  });

  it("cuts the current step off when taken now", async () => {
    const now = new AbortController();
    const slow = defineAutomation({
      name: "x",
      input: z.object({}),
      start: "a",
      steps: {
        a: async ({ wait }) => {
          await wait(ms(60_000));
          return "done";
        },
      },
    });
    const { rec, run } = machine(slow, { control: control({ when: "now", by: "a person" }, now) });
    const ending = run();
    setTimeout(() => now.abort(new Error("taken")), 10);
    expect(await ending).toMatchObject({ status: "needs_takeover", reason: "taken over by a person during a", step: "a" });
    expect(rec.checkpoints).toEqual([]);
  });
});

describe("handovers that resume when solved", () => {
  it("hand their until check over with the takeover", async () => {
    const until = async () => true;
    const a = defineAutomation({
      name: "x",
      input: z.object({}),
      start: "a",
      steps: { a: async ({ handover }) => handover("enter the OTP", { until }) },
    });
    expect(await machine(a).run()).toMatchObject({ status: "needs_takeover", reason: "enter the OTP", step: "a", until });
  });
  it("stop the step at once when a screen asks for a takeover", async () => {
    let screen: (e: Error) => void = () => {};
    const interrupted = new Promise<never>((_, reject) => {
      screen = reject;
    });
    const until = async () => false;
    const a = defineAutomation({
      name: "x",
      input: z.object({}),
      start: "a",
      steps: { a: () => new Promise<"done">(() => setTimeout(() => screen(new Handover("a captcha is showing", until)), 5)) },
    });
    const { rec, run } = machine(a, { interrupted });
    expect(await run()).toMatchObject({ status: "needs_takeover", reason: "a captcha is showing", step: "a", until });
    expect(rec.checkpoints).toEqual([]);
  });
});

describe("a dropped connection", () => {
  const drop = () => new Error("page.goto: net::ERR_INTERNET_DISCONNECTED at https://app.example.com/");
  /** Network deps where `online` answers in turn (true once the list runs out). */
  function network(online: boolean[] = []) {
    const statuses: (string | null)[] = [];
    const deps: NetworkDeps = {
      dropped: async (e) => /net::ERR_/.test(e.message),
      waitForConnection: async () => online.shift() ?? true,
      status: (t) => statuses.push(t),
    };
    return { deps, statuses };
  }
  const flaky = (failures: number, extra: { once?: true | { outcome: () => Promise<null> }; network?: false } = {}, net: object = {}) => {
    let calls = 0;
    const automation = defineAutomation({
      name: "x",
      input: z.object({}),
      network: { retryAfter: [ms(1), ms(1)], ...net },
      start: "a",
      steps: {
        a: {
          ...extra,
          run: async () => {
            calls++;
            if (calls <= failures) throw drop();
            return "done";
          },
        },
      },
    });
    return { automation, calls: () => calls };
  };

  it("waits, then runs the step again, and says so in the log and the status", async () => {
    const { automation, calls } = flaky(2);
    const net = network();
    const { rec, run } = machine(automation, { network: net.deps });
    expect(await run()).toMatchObject({ status: "done" });
    expect(calls()).toBe(3);
    expect(rec.logs.filter((l) => /connection/.test(l))).toEqual([
      expect.stringMatching(/^the connection dropped \(page\.goto: net::ERR_INTERNET_DISCONNECTED.*\); trying a again in 0 s \(1 of 2\)$/),
      "the connection works; running a again",
      expect.stringMatching(/\(2 of 2\)$/),
      "the connection works; running a again",
    ]);
    expect(net.statuses).toEqual([
      expect.stringMatching(/^connection dropped at \d\d:\d\d · try 1 of 2 at \d\d:\d\d$/),
      null,
      expect.any(String),
      null,
    ]);
  });
  it("stops for a takeover once the tries run out", async () => {
    const { automation } = flaky(5);
    expect(await machine(automation, { network: network().deps }).run()).toMatchObject({
      status: "needs_takeover",
      reason: expect.stringMatching(/^a failed: page\.goto: net::ERR_INTERNET_DISCONNECTED.*\(the connection dropped 3 times\)$/s),
    });
  });
  it("stops for a takeover when the connection doesn't come back", async () => {
    const { automation } = flaky(1);
    expect(await machine(automation, { network: network([false]).deps }).run()).toMatchObject({
      status: "needs_takeover",
      reason: expect.stringMatching(/the connection didn't come back within 30 min\)$/),
    });
  });
  it("asks a once step's outcome before running it again, and never repeats a bare once step", async () => {
    let asked = 0;
    const withOutcome = flaky(1, {
      once: {
        outcome: async () => {
          asked++;
          return null;
        },
      },
    });
    expect(await machine(withOutcome.automation, { network: network().deps }).run()).toMatchObject({ status: "done" });
    expect({ asked, calls: withOutcome.calls() }).toEqual({ asked: 1, calls: 2 });

    const bare = flaky(1, { once: true });
    expect(await machine(bare.automation, { network: network().deps }).run()).toMatchObject({
      status: "needs_takeover",
      reason: expect.stringMatching(/^the connection dropped inside a, which must not run twice/),
    });
    expect(bare.calls()).toBe(1);
  });
  it("is an ordinary failure for a step or an automation that turned it off, and for other errors", async () => {
    const step = flaky(1, { network: false });
    expect(await machine(step.automation, { network: network().deps }).run()).toMatchObject({
      status: "needs_takeover",
      reason: expect.stringMatching(/^a failed: page\.goto: net::ERR_INTERNET_DISCONNECTED/),
    });
    const off = defineAutomation({ ...flaky(1).automation, network: false });
    expect(await machine(off, { network: network().deps }).run()).toMatchObject({ status: "needs_takeover" });
    const other = defineAutomation({
      name: "x",
      input: z.object({}),
      start: "a",
      steps: { a: async () => Promise.reject(new Error("no such button")) },
    });
    expect(await machine(other, { network: network().deps }).run()).toMatchObject({ reason: "a failed: no such button" });
  });
  it("ends the wait when the run is stopped", async () => {
    const { automation } = flaky(1, {}, { retryAfter: [ms(60_000)] });
    const { controller, run } = machine(automation, { network: network().deps });
    const ending = run();
    setTimeout(() => controller.abort(new Error("stopped")), 10);
    expect(await ending).toEqual({ status: "stopped" });
  });
});

describe("handing over at the end", () => {
  const two = defineAutomation({
    name: "x",
    input: z.object({ items: z.array(z.string()) }),
    items: (i) => i.items,
    start: "a",
    steps: { a: async () => "done" },
    result: (_state, input) => input.items.length,
  });

  it("waits for a takeover after the last item instead of finishing", async () => {
    const { rec, run } = machine(two, { input: { items: ["x", "y"] }, handoverAtEnd: true });
    expect(await run()).toMatchObject({
      status: "needs_takeover",
      reason: "all done; waiting for a look before it finishes",
      error: null,
      step: null,
      atEnd: true,
    });
    expect(rec.started).toEqual(["a#0", "a#1"]);
  });

  it("finishes, with the result, when resumed from the hold (it runs no step)", async () => {
    const { rec, run } = machine(two, {
      input: { items: ["x", "y"] },
      handoverAtEnd: true,
      position: { step: "a", itemIndex: 2, restarts: 0 },
    });
    expect(await run()).toEqual({ status: "done", result: 2, state: {} });
    expect(rec.started).toEqual([]);
  });

  it("holds again after an item is run again", async () => {
    const { rec, run } = machine(two, {
      input: { items: ["x", "y"] },
      handoverAtEnd: true,
      position: { step: "a", itemIndex: 1, restarts: 0 },
    });
    expect(await run()).toMatchObject({ status: "needs_takeover", atEnd: true });
    expect(rec.started).toEqual(["a#1"]);
  });
});
