import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { BatchItemCommand, type PageCommand, type PageResult, SecretName, Target } from "@baton/shared";
import { readAllStdin } from "@baton/shared/terminal";
import { z } from "zod";
import type { CliContext } from "../context.ts";
import { UsageError, validated } from "../values.ts";
import { type Command, flag, type OptionSpec, str, type Values } from "./types.ts";

const BatchCommands = z.array(BatchItemCommand).min(1).max(20);

const TARGET_OPTIONS: OptionSpec = {
  ref: { type: "string" },
  role: { type: "string" },
  name: { type: "string" },
  label: { type: "string" },
  text: { type: "string" },
  selector: { type: "string" },
  exact: { type: "boolean" },
  nth: { type: "string" },
};
const CLAIM: OptionSpec = { claim: { type: "string" } };
const TARGET_USAGE =
  "(--ref <ref> | --role <role> [--name <name>] | --label <label> | --text <text> | --selector <css>) [--exact] [--nth <n>]";

function targetOf(values: Values): Target {
  const nth = str(values.nth);
  return validated(
    Target,
    {
      ...(str(values.ref) !== undefined ? { ref: str(values.ref) } : {}),
      ...(str(values.role) !== undefined ? { role: str(values.role) } : {}),
      ...(str(values.name) !== undefined ? { name: str(values.name) } : {}),
      ...(str(values.label) !== undefined ? { label: str(values.label) } : {}),
      ...(str(values.text) !== undefined ? { text: str(values.text) } : {}),
      ...(str(values.selector) !== undefined ? { selector: str(values.selector) } : {}),
      ...(flag(values.exact) ? { exact: true } : {}),
      ...(nth !== undefined ? { nth: Number.parseInt(nth, 10) } : {}),
    },
    "element",
  );
}

async function readBatch(source: string | undefined): Promise<z.infer<typeof BatchCommands>> {
  if (!source) throw new UsageError("give @commands.json or - for stdin");
  const text = source === "-" ? await readAllStdin() : source.startsWith("@") ? await readFile(source.slice(1), "utf8") : source;
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch (e) {
    throw new UsageError(`commands are not valid JSON: ${(e as Error).message}`);
  }
  const commands = validated(BatchCommands, parsed, "commands");
  return commands.map((cmd) => (cmd.kind === "upload" ? { ...cmd, files: cmd.files.map((f) => resolve(f)) } : cmd));
}

/** Sends one page command with the claim, and prints the result (short; --json for all of it). */
async function send(ctx: CliContext, id: string | undefined, values: Values, command: PageCommand, show: (r: PageResult) => string) {
  if (!id) throw new UsageError("say which run");
  const claim = str(values.claim) ?? (ctx.env.BATON_CLAIM || undefined);
  if (!claim) throw new UsageError("page commands need your claim: --claim, or BATON_CLAIM from `baton takeover claim`");
  const result = await (await ctx.client()).call("runs.page", { params: { id }, body: { claim, command } });
  ctx.io.out(ctx.json ? JSON.stringify(result) : show(result));
  return result.batch?.failed ? 1 : 0;
}

const where = (r: PageResult) => `ok · ${r.title || "(no title)"} · ${r.url}`;

const showBatch = (r: PageResult): string => {
  const b = r.batch;
  if (!b) return where(r);
  if (b.failed) {
    const head = `failed at #${b.failed.index} (${b.done} done): ${b.failed.error}`;
    return r.text ? `${head}\n${r.text}` : head;
  }
  if (r.text) return r.text;
  return `ok · ${b.done} commands · ${r.title || "(no title)"} · ${r.url}`;
};

const pageCommand = (
  sub: string,
  usage: string,
  summary: string,
  build: (args: string[], values: Values) => Promise<PageCommand> | PageCommand,
  options: OptionSpec = {},
  show: (r: PageResult) => string = where,
  args: string[] = [],
): Command => ({
  name: ["page", sub],
  usage: `<run> ${usage}`.trim(),
  summary,
  options: { ...CLAIM, ...options },
  args: ["run", ...args],
  rest: true,
  async run(ctx, [id, ...rest], values) {
    return send(ctx, id, values, await build(rest, values), show);
  },
});

export const pageCommands: Command[] = [
  pageCommand(
    "snapshot",
    "[--usable] [--changes] [--within <ref>]",
    "The run's page as text: roles, names, values, and element refs (for agents)",
    (_a, v) => {
      const within = str(v.within);
      if (within === "") throw new UsageError("--within needs a ref");
      return {
        kind: "snapshot",
        ...(flag(v.usable) ? { view: "usable" as const } : {}),
        ...(flag(v.changes) ? { changes: true } : {}),
        ...(within !== undefined ? { within } : {}),
      };
    },
    {
      usable: { type: "boolean" },
      changes: { type: "boolean" },
      within: { type: "string" },
    },
    (r) => r.text ?? "",
  ),
  pageCommand(
    "screenshot",
    "[--full]",
    "A picture of the run's tab; prints where it was saved",
    (_a, v) => ({ kind: "screenshot", ...(flag(v.full) ? { fullPage: true } : {}) }),
    { full: { type: "boolean" } },
    (r) => r.file?.path ?? "",
  ),
  pageCommand(
    "click",
    TARGET_USAGE,
    "Click an element in the run's tab",
    (_a, v) => ({ kind: "click", target: targetOf(v) }),
    TARGET_OPTIONS,
  ),
  pageCommand(
    "fill",
    `<value> ${TARGET_USAGE}`,
    "Type a value into a field (replacing what's there)",
    ([value], v) => ({ kind: "fill", target: targetOf(v), value: value ?? "" }),
    TARGET_OPTIONS,
    where,
    ["value"],
  ),
  pageCommand(
    "fill-secret",
    `<secret> ${TARGET_USAGE}`,
    "Fill a stored secret by name into a password field on one of its allowed sites",
    ([secret], v) => ({ kind: "fillSecret", target: targetOf(v), secret: validated(SecretName, secret, "secret") }),
    TARGET_OPTIONS,
    where,
    ["secret"],
  ),
  {
    name: ["page", "secrets"],
    usage: "<run>",
    summary: "List secret names and allowed sites that can be filled in this run",
    args: ["run"],
    async run(ctx, [id]) {
      if (!id) throw new UsageError("say which run");
      const list = await (await ctx.client()).call("runs.secrets", { params: { id } });
      if (ctx.json) {
        ctx.io.out(JSON.stringify(list));
      } else if (list.length === 0) {
        ctx.io.out("no fillable secrets for this run");
      } else {
        ctx.io.out(list.map((s) => `${s.name}  ${s.sites.join(", ")}`).join("\n"));
      }
      return 0;
    },
  },
  pageCommand(
    "select",
    `<option> ${TARGET_USAGE}`,
    "Choose an option of a <select> by its text",
    ([option], v) => ({ kind: "select", target: targetOf(v), option: option ?? "" }),
    TARGET_OPTIONS,
    where,
    ["option"],
  ),
  pageCommand(
    "press",
    `<key> [${TARGET_USAGE}]`,
    "Press a key (Enter, Escape, Tab, Control+A…), optionally in an element",
    ([key], v) => {
      const hasTarget = ["ref", "role", "label", "text", "selector"].some((k) => str(v[k]) !== undefined);
      return { kind: "press", key: key ?? "", ...(hasTarget ? { target: targetOf(v) } : {}) };
    },
    TARGET_OPTIONS,
    where,
    ["key"],
  ),
  pageCommand("goto", "<url>", "Open a URL in the run's tab", ([url]) => ({ kind: "goto", url: url ?? "" }), {}, where, ["url"]),
  pageCommand(
    "upload",
    `<file>... ${TARGET_USAGE}`,
    "Give files (on the baton machine) to a file input",
    (files, v) => {
      if (files.length === 0) throw new UsageError("name at least one file");
      return { kind: "upload", target: targetOf(v), files: files.map((f) => resolve(f)) };
    },
    TARGET_OPTIONS,
  ),
  pageCommand(
    "eval",
    "<code>|-",
    "Run code with `page` and `context` in scope (an async function body); prints what it returns",
    async ([code]) => ({ kind: "eval", code: code === "-" ? await readAllStdin() : (code ?? "") }),
    {},
    (r) => JSON.stringify(r.value ?? null, null, 2),
    ["code"],
  ),
  pageCommand(
    "action",
    "<name>",
    "Run one of the automation's takeover actions",
    ([name]) => ({ kind: "action", name: name ?? "" }),
    {},
    where,
    ["name"],
  ),
  pageCommand(
    "batch",
    "<@commands.json|->",
    "Run 1 to 20 page commands in order, stopping at the first that fails",
    async ([source]) => ({ kind: "batch", commands: await readBatch(source) }),
    {},
    showBatch,
    ["commands"],
  ),
];
