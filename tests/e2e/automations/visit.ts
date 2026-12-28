/**
 * A test automation for the end-to-end tests: opens the test site's form and types into it, with short waits
 * after a dropped connection so a test doesn't wait minutes.
 */
import { defineAutomation, ms, seconds } from "@thirailabs/baton";
import { z } from "zod";

export default defineAutomation({
  name: "visit",
  describe: "Open the new-listing form and type a title",
  input: z.object({ site: z.url(), title: z.string() }),
  state: z.object({ typed: z.string().nullable().default(null) }),
  network: { retryAfter: [ms(500), seconds(1), seconds(2), seconds(3)] },
  pace: "brisk",
  start: "open",
  steps: {
    open: async ({ page, input }) => {
      await page.goto(new URL("/listings/new", input.site).href);
      if (new URL(page.url()).pathname !== "/listings/new") throw new Error(`not signed in (on ${page.url()})`);
      return "type";
    },
    type: async ({ page, input, state, type, pause }) => {
      const title = page.getByLabel("Title", { exact: true });
      await type(title, input.title);
      await pause();
      state.typed = await title.inputValue();
      return "done";
    },
  },
  result: (state) => ({ typed: state.typed }),
});
