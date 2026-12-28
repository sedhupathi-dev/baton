/** A test automation for the proxy tests: opens a page, then tries the requests that wouldn't use the browser. */
import { defineAutomation } from "@thirailabs/baton";
import { z } from "zod";

export default defineAutomation({
  name: "proxy-visit",
  describe: "Open a page and report how requests from the script go",
  input: z.object({ url: z.url(), direct: z.url() }),
  state: z.object({
    page: z.string().default(""),
    request: z.string().default(""),
    fetch: z.string().default(""),
  }),
  pace: "brisk",
  start: "open",
  steps: {
    open: async ({ page, input, state }) => {
      await page.goto(input.url);
      state.page = await page.locator("body").innerText();
      const said = (e: unknown) => (e as Error).message;
      state.request = await page.request.get(input.direct).then((r) => `status ${r.status()}`, said);
      await page.route("**/routed", async (route) => {
        state.fetch = await route.fetch({ url: input.direct }).then((r) => `status ${r.status()}`, said);
        await route.fulfill({ body: "done" });
      });
      await page.goto(new URL("/routed", input.url).href);
      return "done";
    },
  },
  result: (state) => state,
});
