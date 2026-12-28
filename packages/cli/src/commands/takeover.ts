import { hostname, userInfo } from "node:os";
import { Name, type RunDetail, TakeWhen } from "@baton/shared";
import type { CliContext } from "../context.ts";
import { UsageError, validated } from "../values.ts";
import { printRunDetail } from "./runs.ts";
import { type Command, type OptionValue, str } from "./types.ts";

/** The claim id from `--claim`, else BATON_CLAIM (set it once: `export BATON_CLAIM=$(baton takeover claim …)`). */
const claimOf = (ctx: CliContext, value: OptionValue) => str(value) ?? (ctx.env.BATON_CLAIM || undefined);
const runId = (id: string | undefined) => {
  if (!id) throw new UsageError("say which run");
  return id;
};
const claimOption = { claim: { type: "string" as const } };
const POLL_MS = 1000;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
/** Who's taking control: `--as`, else BATON_AGENT, else user@host. */
const asOf = (ctx: CliContext, value: OptionValue) => str(value) ?? ctx.env.BATON_AGENT ?? `${userInfo().username}@${hostname()}`;

/**
 * Claims a run. From a running script, control passes at the boundary `when` names: this waits for it, so the
 * claim works once it's printed.
 */
async function claimRun(
  ctx: CliContext,
  id: string,
  as: string,
  when: TakeWhen,
  { quiet = false }: { quiet?: boolean } = {},
): Promise<{ claimId: string; run: RunDetail }> {
  const client = await ctx.client();
  const claimed = await client.call("runs.claim", { params: { id }, body: { as, when } });
  let run = claimed.run;
  // The server names signed-in users itself, so ask it what this claim is called.
  const name = run.controlRequest?.name ?? run.controller?.name ?? as;
  if (run.status === "running" && !ctx.json && !quiet) ctx.io.err(`Asked the script for control (${WHEN_WORDS[when]})…`);
  while (run.status === "running" && run.controlRequest?.name === name) {
    await sleep(POLL_MS);
    run = await client.call("runs.get", { params: { id: run.id } });
  }
  if (run.controller?.name !== name)
    throw new Error(`control didn't pass to you: the run is ${run.status}${run.reason ? ` (${run.reason})` : ""}`);
  return { claimId: claimed.claimId, run };
}

const WHEN_WORDS: Record<TakeWhen, string> = { now: "now", step: "after this step", item: "after this item", end: "at the end" };

export const takeoverCommands: Command[] = [
  {
    name: ["takeover", "claim"],
    usage: "<run> [--as <name>] [--when step|item|end|now]",
    summary:
      "Take control of a run; prints the claim id (export BATON_CLAIM=…). A running script hands over after this step (default), this item, at the end (after the last item), or now",
    options: { as: { type: "string" }, when: { type: "string" } },
    args: ["run"],
    async run(ctx, [id], values) {
      const as = asOf(ctx, values.as);
      const when = validated(TakeWhen, str(values.when) ?? "step", "--when");
      const { claimId, run } = await claimRun(ctx, runId(id), as, when);
      if (ctx.json) ctx.io.out(JSON.stringify({ claimId, run }));
      else {
        ctx.io.out(claimId);
        ctx.io.err(
          `You control ${run.id} as ${run.controller?.name ?? as}. Pass the claim with --claim or BATON_CLAIM; resume, release or park when done.`,
        );
      }
      return 0;
    },
  },
  {
    name: ["takeover", "start"],
    usage: "<profile> [--url <url>] [--as <name>]",
    summary:
      "Open a tab in the profile's browser (at the URL) as a manual run you control, for the page commands without an automation; prints the claim id. `baton resume <run>` ends it",
    options: { url: { type: "string" }, as: { type: "string" } },
    args: ["profile"],
    async run(ctx, [profile], values) {
      const as = asOf(ctx, values.as);
      const url = str(values.url);
      const client = await ctx.client();
      let run = await client.call("runs.manual", {
        body: { profile: validated(Name, profile, "profile name"), ...(url ? { url } : {}) },
      });
      // It's queued until the profile's browser is free; then control passes at the end of its one step.
      let said = "";
      while (run.status === "queued") {
        const waiting = run.waitingFor ? `Waiting: ${run.waitingFor}…` : "";
        if (waiting && waiting !== said && !ctx.json) ctx.io.err(waiting);
        said = waiting;
        await sleep(POLL_MS);
        run = await client.call("runs.get", { params: { id: run.id } });
      }
      const claimed = await claimRun(ctx, run.id, as, "end", { quiet: true });
      if (ctx.json) ctx.io.out(JSON.stringify(claimed));
      else {
        ctx.io.out(claimed.claimId);
        ctx.io.err(
          `Manual run ${run.id} on ${run.profile}: you control it as ${claimed.run.controller?.name ?? as}${claimed.run.atEnd ? "" : ` (it stopped: ${claimed.run.reason ?? "see baton runs show"})`}. ` +
            `Pass the claim with --claim or BATON_CLAIM, use \`baton page … ${run.id}\`, and end it with \`baton resume ${run.id}\`.`,
        );
      }
      return 0;
    },
  },
  {
    name: ["takeover", "release"],
    usage: "<run> [--claim <id>]",
    summary: "Give control back: the run waits for someone else",
    options: claimOption,
    args: ["run"],
    async run(ctx, [id], values) {
      const claim = claimOf(ctx, values.claim);
      if (!claim) throw new UsageError("give the claim with --claim or BATON_CLAIM");
      printRunDetail(ctx, await (await ctx.client()).call("runs.release", { params: { id: runId(id) }, body: { claim } }));
      return 0;
    },
  },
  {
    name: ["resume"],
    usage: "<run> [--from <step>] [--item <n>] [--claim <id>]",
    summary:
      "Hand a waiting or parked run back to the script (default: the step that didn't finish); a run held at the end finishes, --item runs an item again",
    options: { from: { type: "string" }, item: { type: "string" }, ...claimOption },
    args: ["run"],
    async run(ctx, [id], values) {
      const itemText = str(values.item);
      const item = itemText === undefined ? undefined : Number.parseInt(itemText, 10);
      if (item !== undefined && !(Number.isInteger(item) && item >= 0)) throw new UsageError("--item is the item's number, from 0");
      const claim = claimOf(ctx, values.claim);
      const from = str(values.from);
      const run = await (await ctx.client()).call("runs.resume", {
        params: { id: runId(id) },
        body: { ...(claim ? { claim } : {}), ...(from ? { from } : {}), ...(item !== undefined ? { item } : {}) },
      });
      printRunDetail(ctx, run);
      return 0;
    },
  },
  {
    name: ["park"],
    usage: "<run> [--reason <text>] [--claim <id>]",
    summary: "Give a waiting run up for now: its tab closes, its browser is let go; resume it later",
    options: { reason: { type: "string" }, ...claimOption },
    args: ["run"],
    async run(ctx, [id], values) {
      const claim = claimOf(ctx, values.claim);
      const reason = str(values.reason);
      const run = await (await ctx.client()).call("runs.park", {
        params: { id: runId(id) },
        body: { ...(claim ? { claim } : {}), ...(reason ? { reason } : {}) },
      });
      printRunDetail(ctx, run);
      return 0;
    },
  },
];
