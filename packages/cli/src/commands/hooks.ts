import { DEFAULT_RUN_HOOK_EVENTS, type Hook, HookEvent, HookSpec } from "@baton/shared";
import { printTable } from "../output.ts";
import { UsageError, validated } from "../values.ts";
import { type Command, str, type Values } from "./types.ts";

/** `--on run.done,run.failed` → the events, checked. */
export function eventsOf(text: string | undefined, fallback: HookEvent[]): HookEvent[] {
  if (text === undefined) return fallback;
  return text.split(",").map((e) => validated(HookEvent, e.trim(), "--on event"));
}

/** The hooks for one run, from `--hook-cmd`, `--hook-url` and `--hook-on`. */
export function runHooksOf(values: Values): HookSpec[] {
  const on = eventsOf(str(values["hook-on"]), DEFAULT_RUN_HOOK_EVENTS);
  const out: HookSpec[] = [];
  const cmd = str(values["hook-cmd"]);
  const url = str(values["hook-url"]);
  if (cmd) out.push(validated(HookSpec, { on, command: cmd }, "--hook-cmd"));
  if (url) out.push(validated(HookSpec, { on, webhook: url }, "--hook-url"));
  return out;
}

const hookRow = (h: Hook) => [h.id, h.on.join(","), h.command ? `command: ${h.command}` : `webhook: ${h.webhook}`];

export const hookCommands: Command[] = [
  {
    name: ["hook", "add"],
    usage: "--on <event,...> (--command <shell command> | --webhook <url>)",
    summary: "Add a global hook: a command (event JSON on stdin) or a webhook on these events",
    options: { on: { type: "string" }, command: { type: "string" }, webhook: { type: "string" } },
    async run(ctx, _args, values) {
      const on = str(values.on);
      if (!on) throw new UsageError(`say which events with --on (${HookEvent.options.join(", ")})`);
      const spec = validated(
        HookSpec,
        {
          on: eventsOf(on, []),
          ...(str(values.command) ? { command: str(values.command) } : {}),
          ...(str(values.webhook) ? { webhook: str(values.webhook) } : {}),
        },
        "hook",
      );
      const hook = await (await ctx.client()).call("hooks.add", { body: spec });
      ctx.io.out(ctx.json ? JSON.stringify(hook) : `Added ${hook.id}.`);
      return 0;
    },
  },
  {
    name: ["hook", "list"],
    usage: "",
    summary: "Global hooks",
    async run(ctx) {
      const hooks = await (await ctx.client()).call("hooks.list");
      if (ctx.json) ctx.io.out(JSON.stringify(hooks));
      else printTable(ctx.io, ["hook", "on", "does"], hooks.map(hookRow), "(no global hooks)");
      return 0;
    },
  },
  {
    name: ["hook", "remove"],
    usage: "<id>",
    summary: "Remove a global hook",
    args: ["id"],
    async run(ctx, [id]) {
      await (await ctx.client()).call("hooks.delete", { params: { id: id ?? "" } });
      ctx.io.out(ctx.json ? JSON.stringify({ ok: true }) : "Removed.");
      return 0;
    },
  },
];
