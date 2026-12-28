import { describe, expect, expectTypeOf, it } from "vitest";
import { z } from "zod";
import { defineAutomation, type InputOf, isAutomation, type ResultOf } from "./automation.ts";
import { minutes, seconds } from "./duration.ts";

const listing = defineAutomation({
  name: "upload-listing",
  input: z.object({ items: z.array(z.object({ title: z.string() })), dryRun: z.boolean().default(false) }),
  state: z.object({ uploaded: z.number().default(0) }),
  items: (input) => input.items,
  start: "open",
  steps: {
    open: async () => "fill",
    fill: {
      describe: "Fill the form",
      restartOn: /broken form/,
      run: async ({ item, input }) => {
        expectTypeOf(item).toEqualTypeOf<{ title: string }>();
        expectTypeOf(input.dryRun).toEqualTypeOf<boolean>();
        return "submit";
      },
    },
    submit: {
      once: { outcome: async () => null },
      run: async ({ state }) => {
        state.uploaded++;
        return "done";
      },
    },
  },
  result: (state) => ({ uploaded: state.uploaded }),
});

describe("defineAutomation", () => {
  it("marks the value so the runner can tell it from anything else", () => {
    expect(isAutomation(listing)).toBe(true);
    expect(isAutomation({ ...listing })).toBe(true); // the mark is an own property, so it survives a spread
    expect(isAutomation({ name: "x" })).toBe(false);
    expect(Object.isFrozen(listing)).toBe(true);
  });

  it("rejects bad names, a missing start step and a bad restart limit", () => {
    const steps = { open: async () => "done" as const };
    expect(() => defineAutomation({ name: "Upload Listing", input: z.object({}), start: "open", steps })).toThrow(/lowercase/);
    // @ts-expect-error: "nope" is not a step
    expect(() => defineAutomation({ name: "a", input: z.object({}), start: "nope", steps })).toThrow(/not in steps/);
    expect(() => defineAutomation({ name: "a", input: z.object({}), start: "open", steps, restartLimit: -1 })).toThrow(/restartLimit/);
  });

  it("types the step names, input, state and result", () => {
    defineAutomation({
      name: "typed",
      input: z.object({}),
      start: "a",
      steps: {
        a: async () => "b",
        // @ts-expect-error: "c" is not a step
        b: async () => "c",
      },
    });
    defineAutomation({
      name: "no-items",
      input: z.object({}),
      start: "a",
      steps: {
        a: async ({ item, state }) => {
          expectTypeOf(item).toEqualTypeOf<undefined>();
          expectTypeOf(state).toEqualTypeOf<Record<string, never>>();
          return "done";
        },
      },
    });
    expectTypeOf<InputOf<typeof listing>>().toEqualTypeOf<{ items: { title: string }[]; dryRun?: boolean | undefined }>();
    expectTypeOf<ResultOf<typeof listing>>().toEqualTypeOf<{ uploaded: number }>();
  });
});

describe("durations", () => {
  it("are milliseconds with the unit in the name", () => {
    expect(seconds(5)).toBe(5000);
    expect(minutes(1.5)).toBe(90_000);
    expect(() => seconds(-1)).toThrow(RangeError);
    // @ts-expect-error: a plain number is not a Duration
    const _d: import("./duration.ts").Duration = 5000;
  });
});

describe("rest and the random helpers", () => {
  it("types rest's target as a step name or done", () => {
    defineAutomation({
      name: "breaks",
      input: z.object({}),
      start: "open",
      steps: {
        open: async ({ rest }) => rest(minutes(1), "done"),
        // @ts-expect-error: "nope" is not a step
        other: async ({ rest }) => rest(minutes(1), "nope"),
      },
    });
  });
});
