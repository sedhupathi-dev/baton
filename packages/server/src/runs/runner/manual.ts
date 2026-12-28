import { type Automation, defineAutomation } from "@baton/sdk";
import { z } from "zod";
import { loadAutomation } from "./describe.ts";

/** The name of baton's own automation behind manual runs (reserved: no registered automation may take it). */
export const MANUAL_NAME = "manual";
/** Where a manual run's automation "lives": the run process uses `manualAutomation` instead of loading a file. */
export const MANUAL_PATH = "baton:manual";

/**
 * A manual run: one step that opens the page (if a URL is given), then the run waits for a takeover there, with the
 * browser kept, as runs started with `handoverAtEnd` do. Resuming it ends it.
 */
const typed = defineAutomation({
  name: MANUAL_NAME,
  describe: "Opens a tab in the profile's browser and waits for a takeover there",
  input: z.strictObject({ url: z.url().optional() }),
  start: "open",
  steps: {
    open: {
      describe: "Open the page",
      run: async ({ page, input }) => {
        if (input.url) await page.goto(input.url);
        return "done";
      },
    },
  },
  network: false,
});

/**
 * The same, typed as the run process sees any automation: a loaded file is `Automation` too (its input type is
 * erased, which a typed definition isn't assignable to, since steps take the input as a parameter).
 */
export const manualAutomation = typed as unknown as Automation;

/** The automation a run process runs: baton's own for a manual run, else the file's. */
export const automationAt = (path: string): Promise<Automation> =>
  path === MANUAL_PATH ? Promise.resolve(manualAutomation) : loadAutomation(path);
