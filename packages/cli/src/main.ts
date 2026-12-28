import { parseArgs } from "node:util";
import { ApiError, BATON_VERSION } from "@baton/shared";
import { accountCommands } from "./commands/account.ts";
import { auditCommands } from "./commands/audit.ts";
import { browserCommands, EXIT_OVER_LIMIT } from "./commands/browsers.ts";
import { catalogCommands } from "./commands/catalog.ts";
import { channelCommands } from "./commands/channels.ts";
import { hookCommands } from "./commands/hooks.ts";
import { licenceCommands } from "./commands/licence.ts";
import { linkCommands } from "./commands/links.ts";
import { mcpCommands } from "./commands/mcp.ts";
import { miscCommands } from "./commands/misc.ts";
import { pageCommands } from "./commands/page.ts";
import { runCommands } from "./commands/runs.ts";
import { secretCommands } from "./commands/secrets.ts";
import { settingsCommands } from "./commands/settings.ts";
import { statsCommands } from "./commands/stats.ts";
import { takeoverCommands } from "./commands/takeover.ts";
import type { Command, OptionSpec } from "./commands/types.ts";
import { userCommands } from "./commands/users.ts";
import { type CliDeps, makeContext } from "./context.ts";
import { UsageError } from "./values.ts";

export const COMMANDS: Command[] = [
  ...accountCommands,
  ...settingsCommands,
  ...catalogCommands,
  ...browserCommands,
  ...runCommands,
  ...statsCommands,
  ...takeoverCommands,
  ...linkCommands,
  ...pageCommands,
  ...hookCommands,
  ...channelCommands,
  ...secretCommands,
  ...userCommands,
  ...licenceCommands,
  ...auditCommands,
  ...mcpCommands,
  ...miscCommands,
];

const GLOBAL_OPTIONS: OptionSpec = {
  json: { type: "boolean" },
  help: { type: "boolean", short: "h" },
  version: { type: "boolean", short: "v" },
};

const SERVER_HELP = [
  "  serve                      Start the server (on the server machine)",
  "  init                       Set up this machine as the server: address, port, admin password",
  "  link [dir]                 Make @thirailabs/baton importable in an automations folder (links it to this baton)",
];

export function helpText(): string {
  const lines = COMMANDS.map((c) => `  ${`${c.name.join(" ")} ${c.usage}`.trim().padEnd(48)} ${c.summary}`);
  return [
    "Usage: baton <command> [--json]",
    "",
    "On the server machine:",
    ...SERVER_HELP,
    "",
    "Commands (talk to the server: on its machine through its socket, no sign-in; from elsewhere use ssh, or `baton login --url` with the remote API on):",
    ...lines,
    "",
    "--json prints machine-readable output (for scripts and agents). Exit codes: 0 ok, 1 error, 2 wrong usage, 3 browser limit reached, 4 the run needs a takeover.",
  ].join("\n");
}

/** The command named by the leading words of argv (longest match). */
export function findCommand(argv: string[]): { command: Command; rest: string[] } | null {
  const words = argv.filter((a) => !a.startsWith("-"));
  let best: Command | null = null;
  for (const c of COMMANDS) {
    if (c.name.every((w, i) => words[i] === w) && (!best || c.name.length > best.name.length)) best = c;
  }
  if (!best) return null;
  // Remove the command words (in order) from argv, keeping flags where they were.
  const rest = [...argv];
  for (const w of best.name) rest.splice(rest.indexOf(w), 1);
  return { command: best, rest };
}

/** Runs the CLI and returns the exit code. The CLI only talks to the server's HTTP API; it holds no logic. */
export async function main(argv: string[], deps: CliDeps): Promise<number> {
  const { io } = deps;
  const found = findCommand(argv);
  if (!found) {
    const { values } = parseArgs({ args: argv, options: GLOBAL_OPTIONS, allowPositionals: true, strict: false });
    if (values.version) {
      io.out(BATON_VERSION);
      return 0;
    }
    if (values.help || argv.length === 0) {
      io.out(helpText());
      return values.help ? 0 : 2;
    }
    io.err(`unknown command: ${argv.filter((a) => !a.startsWith("-")).join(" ")}\n\n${helpText()}`);
    return 2;
  }

  const { command, rest } = found;
  const usage = `usage: baton ${command.name.join(" ")} ${command.usage}`.trim();
  let json = false;
  try {
    const parsed = parseArgs({ args: rest, options: { ...GLOBAL_OPTIONS, ...command.options }, allowPositionals: true });
    json = parsed.values.json === true;
    if (parsed.values.help) {
      io.out(`${usage}\n\n${command.summary}`);
      return 0;
    }
    const needed = command.args?.length ?? 0;
    if (parsed.positionals.length < needed) throw new UsageError(`missing ${command.args?.slice(parsed.positionals.length).join(", ")}`);
    if (!command.rest && parsed.positionals.length > needed)
      throw new UsageError(`unexpected ${parsed.positionals.slice(needed).join(" ")}`);
    if (parsed.positionals.length < needed + (command.minRest ?? 0)) throw new UsageError("nothing to change: give at least one setting");
    return (await command.run(makeContext(deps, json), parsed.positionals, parsed.values)) ?? 0;
  } catch (e) {
    if (e instanceof UsageError || (e as { code?: string }).code === "ERR_PARSE_ARGS_UNKNOWN_OPTION") {
      io.err(`${(e as Error).message}\n${usage}`);
      return 2;
    }
    if (e instanceof ApiError) {
      if (json) io.out(JSON.stringify({ error: e.code, message: e.message, ...(e.details !== undefined ? { details: e.details } : {}) }));
      else io.err(`error: ${e.message}`);
      return e.code === "over_limit" ? EXIT_OVER_LIMIT : 1;
    }
    if (json) io.out(JSON.stringify({ error: "internal", message: (e as Error).message }));
    else io.err(`error: ${(e as Error).message}`);
    return 1;
  }
}
