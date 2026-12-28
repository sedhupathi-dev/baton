import type { Client } from "@baton/shared";
import { describe, expect, expectTypeOf, it } from "vitest";
import { z } from "zod";
import { defineAutomation } from "./automation.ts";
import { startRun } from "./client.ts";
import { ms } from "./duration.ts";

const upload = defineAutomation({
  name: "upload-listing",
  input: z.object({ titles: z.array(z.string()) }),
  state: z.object({ created: z.array(z.string()).default([]) }),
  start: "open",
  steps: { open: async () => "done" },
  result: (state) => ({ created: state.created }),
});

const detail = (status: string, result: unknown = null) => ({
  id: "r_1",
  automation: "upload-listing",
  profile: "acct-a",
  status,
  createdAt: "2026-11-22T10:00:00.000Z",
  startedAt: null,
  endedAt: null,
  step: null,
  item: null,
  reason: null,
  error: null,
  input: {},
  state: null,
  result,
  unfinishedStep: null,
  files: [],
  stats: null,
});

describe("startRun", () => {
  it("types the input and the result from the automation, and waits for the end", async () => {
    const replies = [detail("queued"), detail("running"), detail("done", { created: ["7"] })];
    const sent: unknown[] = [];
    const client = {
      call: async (_name: string, input: { body?: unknown }) => {
        if (input?.body) sent.push(input.body);
        return replies.shift();
      },
    } as unknown as Client;
    const run = await startRun(client, upload, "acct-a", { titles: ["Brass lamp"] });
    expect(sent).toEqual([{ automation: "upload-listing", profile: "acct-a", input: { titles: ["Brass lamp"] } }]);
    const end = await run.finished({ poll: ms(1) });
    expect(end).toMatchObject({ status: "done", result: { created: ["7"] } });
    expectTypeOf(end.result).toEqualTypeOf<{ created: string[] } | null>();
    // @ts-expect-error: the input is checked against the automation's schema
    void startRun(client, upload, "acct-a", { titles: [1] }).catch(() => {});
  });
});
