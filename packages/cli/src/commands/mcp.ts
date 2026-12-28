import { UsageError } from "../values.ts";
import { type Command, flag, str } from "./types.ts";

function parseOnly(raw: string | undefined): Set<string> | undefined {
  if (raw === undefined) return undefined;
  const names = raw
    .split(",")
    .map((s) => s.trim())
    .filter((s) => s.length > 0);
  if (names.length === 0) throw new UsageError("--only requires at least one automation name");
  return new Set(names);
}

export const mcpCommands: Command[] = [
  {
    name: ["mcp"],
    usage: "[--only <a,b>] [--no-takeover] [--as <name>]",
    summary: "Run an MCP server over stdio exposing automations and takeover tools for AI agents",
    options: {
      only: { type: "string" },
      "no-takeover": { type: "boolean" },
      as: { type: "string" },
    },
    async run(ctx, _positionals, values) {
      const only = parseOnly(str(values.only));
      const noTakeover = flag(values["no-takeover"]);
      const as = str(values.as);
      try {
        // Load @baton/mcp lazily so other CLI commands don't pay the MCP SDK startup cost.
        const { startMcpStdio } = await import("@baton/mcp");
        await startMcpStdio({
          getClient: () => ctx.client(),
          only,
          noTakeover,
          as,
          onError: (msg) => ctx.io.err(msg),
          signal: ctx.signal,
        });
        return 0;
      } catch (e) {
        ctx.io.err(`error: ${e instanceof Error ? e.message : String(e)}`);
        return 1;
      }
    },
  },
];
