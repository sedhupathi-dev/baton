/** A test automation for the proxy tests: a step that times out on a page that's there. */
import { defineAutomation } from "@thirailabs/baton";
import { z } from "zod";

export default defineAutomation({
  name: "proxy-stuck",
  describe: "Open a page and wait for something that never comes",
  input: z.object({ url: z.url() }),
  state: z.object({}),
  pace: "brisk",
  start: "open",
  steps: {
    open: async ({ page, input }) => {
      await page.goto(input.url);
      await page.locator("#never-there").click({ timeout: 1000 });
      return "done";
    },
  },
});
