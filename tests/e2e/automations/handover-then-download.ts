/**
 * Test automation for end-to-end tests: hands over on the download page so page commands can run, then downloads a
 * file after resume (verifying that closing the page-tool connection did not reset Chrome's download folder).
 */
import { readFile } from "node:fs/promises";
import { defineAutomation } from "@thirailabs/baton";
import { z } from "zod";

export default defineAutomation({
  name: "handover-then-download",
  describe: "Hands over first, then downloads a file after resume",
  input: z.object({ site: z.url(), saveTo: z.string() }),
  state: z.object({ saved: z.string().nullable().default(null) }),
  pace: "brisk",
  start: "pause",
  steps: {
    pause: async ({ page, input, handover }) => {
      await page.goto(new URL("/download", input.site).href);
      return handover("ready for page commands before downloading");
    },
    download: async ({ page, input, state }) => {
      const [download] = await Promise.all([page.waitForEvent("download"), page.locator("#file").click()]);
      await download.saveAs(input.saveTo);
      state.saved = await readFile(input.saveTo, "utf8");
      return "done";
    },
  },
  result: (state) => ({ saved: state.saved }),
});
