import type { CliContext } from "../context.ts";
import { formatTime, printTable } from "../output.ts";
import { UsageError } from "../values.ts";
import type { Command } from "./types.ts";

async function make(ctx: CliContext, runId: string): Promise<number> {
  const link = await (await ctx.client()).call("runs.link", { params: { id: runId } });
  if (ctx.json) ctx.io.out(JSON.stringify(link));
  else {
    // Alone on standard output, so it can be piped on.
    ctx.io.out(link.url);
    ctx.io.err(`Works once, until ${formatTime(link.expiresAt)}. Its id is ${link.id}; the address isn't shown again.`);
  }
  return 0;
}

export const linkCommands: Command[] = [
  // `rest` so that the run is optional to the parser and a missing or extra word is named here.
  {
    name: ["takeover-link"],
    usage: "<run>",
    summary: "Make a link that hands a waiting run to whoever opens it (team licence)",
    rest: true,
    async run(ctx, rest) {
      const [runId, ...more] = rest;
      if (!runId || more.length > 0) throw new UsageError("say which one run");
      return make(ctx, runId);
    },
  },
  {
    name: ["takeover-link", "list"],
    usage: "",
    summary: "Takeover links that can still be used, or are in use (admin only)",
    async run(ctx) {
      const links = await (await ctx.client()).call("links.list");
      if (ctx.json) ctx.io.out(JSON.stringify(links));
      else
        printTable(
          ctx.io,
          ["id", "run", "profile", "made by", "state", "until"],
          links.map((l) => [
            l.id,
            l.runId,
            l.profile,
            l.createdBy,
            l.state === "open" ? "not used" : `in use (${l.usedBy})`,
            formatTime(l.sessionUntil ?? l.expiresAt),
          ]),
        );
      return 0;
    },
  },
  {
    name: ["takeover-link", "revoke"],
    usage: "<id>",
    summary: "End a takeover link and its session (admin only)",
    args: ["id"],
    async run(ctx, [id = ""]) {
      await (await ctx.client()).call("links.revoke", { params: { id } });
      ctx.io.out(ctx.json ? JSON.stringify({ ok: true }) : `Link ${id} is revoked.`);
      return 0;
    },
  },
];
