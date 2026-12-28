/**
 * A test automation for the end-to-end tests: waits a moment, then downloads a file from the test site and saves
 * it where the input says (two of these at once in one browser must each get their own file).
 */
import { readFile } from "node:fs/promises";
import { defineAutomation } from "@thirailabs/baton";
import { z } from "zod";

export default defineAutomation({
  name: "download",
  describe: "Download the test site's report",
  input: z.object({ site: z.url(), n: z.string(), waitMs: z.int().min(0), saveTo: z.string() }),
  state: z.object({ saved: z.string().nullable().default(null) }),
  pace: "brisk",
  start: "download",
  steps: {
    download: async ({ page, input, state }) => {
      await page.goto(new URL("/download", input.site).href);
      await page.waitForTimeout(input.waitMs);
      const href = new URL(`/download/report.txt?n=${input.n}`, input.site).href;
      await page.locator("#file").evaluate((a, h) => a.setAttribute("href", h), href);
      const [download] = await Promise.all([page.waitForEvent("download"), page.locator("#file").click()]);
      await download.saveAs(input.saveTo);
      state.saved = await readFile(input.saveTo, "utf8");
      return "done";
    },
  },
  result: (state) => ({ saved: state.saved }),
});
