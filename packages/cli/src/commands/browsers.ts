import { ApiError, type Browser, Name, OverLimit } from "@baton/shared";
import { formatTime, printTable } from "../output.ts";
import { validated } from "../values.ts";
import { describeMachine } from "./account.ts";
import { type Command, flag } from "./types.ts";

/** Exit code when the browser limit stopped an open. */
export const EXIT_OVER_LIMIT = 3;

const browserRow = (b: Browser) => [
  b.profile,
  b.state,
  String(b.pid ?? "—"),
  `${b.holders.length}`,
  b.overLimit ? "yes" : "",
  formatTime(b.openedAt),
];

export const browserCommands: Command[] = [
  {
    name: ["profile", "open"],
    usage: "<name> [--over-limit]",
    summary: "Open the profile's browser (asks first when every browser slot is in use)",
    options: { "over-limit": { type: "boolean" } },
    args: ["name"],
    async run(ctx, [profileName], values) {
      const client = await ctx.client();
      const params = { name: validated(Name, profileName, "profile name") };
      const open = (overLimit: boolean) => client.call("browser.open", { params, body: { overLimit } });
      let result: Awaited<ReturnType<typeof open>>;
      try {
        result = await open(flag(values["over-limit"]));
      } catch (e) {
        if (!(e instanceof ApiError) || e.code !== "over_limit") throw e;
        const details = OverLimit.safeParse(e.details);
        if (ctx.json || !ctx.interactive || !details.success) {
          if (ctx.json) ctx.io.out(JSON.stringify({ error: e.code, message: e.message, details: e.details }));
          else ctx.io.err(`${e.message}. Add --over-limit to open it anyway.`);
          return EXIT_OVER_LIMIT;
        }
        const d = details.data;
        ctx.io.err(`All ${d.max} browsers are in use (${d.browsers.join(", ")}).`);
        ctx.io.err(`Machine now: ${describeMachine(d.machine)}`);
        const answer = await ctx.prompter.ask(
          `Open anyway as browser ${d.open + 1} of ${d.max}? Runs won't start until fewer than ${d.max} are open. [y/N]`,
        );
        if (!/^y(es)?$/i.test(answer.trim())) {
          ctx.io.err("Not opened.");
          return EXIT_OVER_LIMIT;
        }
        result = await open(true);
      }
      const b = result.browser;
      if (ctx.json) ctx.io.out(JSON.stringify(result));
      else
        ctx.io.out(
          `${b.profile}: browser ${b.state} (pid ${b.pid ?? "—"}${b.overLimit ? ", over the limit" : ""}${b.proxy ? `, through the proxy ${b.proxy}` : ""}). It closes on its own when nobody uses it; \`baton profile close ${b.profile}\` when done.`,
        );
      return 0;
    },
  },
  {
    name: ["profile", "close"],
    usage: "<name> [--force]",
    summary: "Close the profile's browser (--force even while a run uses it)",
    options: { force: { type: "boolean" } },
    args: ["name"],
    async run(ctx, [profileName], values) {
      await (await ctx.client()).call("browser.close", {
        params: { name: validated(Name, profileName, "profile name") },
        query: { force: flag(values.force) },
      });
      ctx.io.out(ctx.json ? JSON.stringify({ ok: true }) : `Closed the browser of ${profileName}.`);
      return 0;
    },
  },
  {
    name: ["browser", "list"],
    usage: "",
    summary: "Open browsers",
    async run(ctx) {
      const browsers = await (await ctx.client()).call("browsers.list");
      if (ctx.json) ctx.io.out(JSON.stringify(browsers));
      else
        printTable(ctx.io, ["profile", "state", "pid", "holders", "over limit", "opened"], browsers.map(browserRow), "(no browsers open)");
      return 0;
    },
  },
];
