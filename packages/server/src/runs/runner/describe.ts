import { pathToFileURL } from "node:url";
import { type Automation, isAutomation, type Step } from "@baton/sdk";
import { type AutomationInfo, HookSpec, Name } from "@baton/shared";

/** Imports an automation file and returns its default export, or throws a message a person can act on. */
export async function loadAutomation(path: string): Promise<Automation> {
  let mod: { default?: unknown };
  try {
    mod = (await import(pathToFileURL(path).href)) as { default?: unknown };
  } catch (e) {
    throw new Error(`could not load ${path}: ${e instanceof Error ? e.message : String(e)}`);
  }
  if (!isAutomation(mod.default)) throw new Error(`${path} must \`export default defineAutomation({ … })\``);
  return mod.default;
}

type ZodNode = { _zod: { def: Record<string, unknown>; innerType?: unknown }; meta?: () => { sensitive?: unknown } | undefined };

const isZod = (v: unknown): v is ZodNode => typeof v === "object" && v !== null && "_zod" in v;
const isMarked = (node: unknown) => isZod(node) && node.meta?.()?.sensitive === true;

/** Every schema in `input` marked with `sensitive()`, wherever it sits. */
function markedIn(input: unknown): Set<unknown> {
  const marked = new Set<unknown>();
  const seen = new Set<unknown>();
  const visit = (v: unknown): void => {
    if (typeof v !== "object" || v === null || seen.has(v)) return;
    seen.add(v);
    if (isZod(v)) {
      if (isMarked(v)) marked.add(v);
      // A lazy schema keeps what it stands for outside its definition.
      if (v._zod.def.type === "lazy") visit(v._zod.innerType);
      visit(v._zod.def);
    } else if (Array.isArray(v) || Object.getPrototypeOf(v) === Object.prototype || Object.getPrototypeOf(v) === null) {
      for (const child of Object.values(v)) visit(child);
    }
  };
  visit(input);
  return marked;
}

/**
 * The input as JSON Schema (null when it has no such form), with every `sensitive()` mark in it. Throws when a mark
 * would be lost: the server only knows what to encrypt from this.
 */
function inputJsonSchema(input: Automation["input"]): unknown {
  const marked = markedIn(input);
  const reached = new Set<unknown>();
  const lost = (why: string) =>
    new Error(`the input uses sensitive() but ${why}, so baton couldn't protect it; keep transforms out of the marked parts`);
  let schema: unknown;
  try {
    schema = input.toJSONSchema({
      io: "input",
      unrepresentable: "any",
      override: ({ zodSchema, jsonSchema }) => {
        if (!isMarked(zodSchema)) return;
        reached.add(zodSchema);
        (jsonSchema as Record<string, unknown>).sensitive = true;
      },
    });
  } catch (e) {
    if (marked.size > 0) throw lost(`it has no JSON Schema form (${e instanceof Error ? e.message : String(e)})`);
    // some schemas (transforms, custom checks) have no JSON Schema form; the form then takes plain JSON
    return null;
  }
  if ([...marked].some((node) => !reached.has(node))) throw lost("a marked part is missing from its JSON Schema form");
  return schema;
}

/** What the web UI, the CLI and the server need to know about an automation, without running it. */
export function describeAutomation(automation: Automation): AutomationInfo {
  const name = Name.safeParse(automation.name);
  if (!name.success) throw new Error(`automation name "${automation.name}": ${name.error.issues[0]?.message ?? "invalid"}`);
  const steps = Object.entries(automation.steps as Record<string, Step<unknown, string>>).map(([stepName, step]) => ({
    name: stepName,
    describe: typeof step === "function" ? null : (step.describe ?? null),
    once: typeof step !== "function" && step.once !== undefined,
  }));
  const inputSchema = inputJsonSchema(automation.input);
  return {
    name: name.data,
    describe: automation.describe ?? null,
    sites: [...(automation.sites ?? [])],
    start: automation.start,
    steps,
    items: automation.items !== undefined,
    hooks: (automation.hooks ?? []).map((h) => HookSpec.parse(h)),
    actions: Object.entries(automation.actions ?? {}).map(([name, a]) => ({ name, describe: a.describe ?? null })),
    screens: Object.entries(automation.screens ?? {}).map(([name, screen]) => ({
      name,
      kind: screen.handover !== undefined ? "handover" : "close",
      describe:
        screen.describe ??
        (screen.handover !== undefined ? screen.handover : screen.close === "Escape" ? "presses Escape" : "clicks its close control"),
      resumesWhenSolved: screen.until !== undefined,
    })),
    pace: automation.pace ?? "normal",
    networkRetry: automation.network !== false,
    inputSchema,
  };
}
