import type { Tool } from "@modelcontextprotocol/server";

const READ_ONLY = { readOnlyHint: true, destructiveHint: false } as const;
const READ_ONLY_OPEN_WORLD = { readOnlyHint: true, destructiveHint: false, openWorldHint: true } as const;
const SAFE_MUTATING = { readOnlyHint: false, destructiveHint: false } as const;
const SAFE_MUTATING_OPEN_WORLD = { readOnlyHint: false, destructiveHint: false, openWorldHint: true } as const;
const DESTRUCTIVE = { readOnlyHint: false, destructiveHint: true } as const;
const DESTRUCTIVE_OPEN_WORLD = { readOnlyHint: false, destructiveHint: true, openWorldHint: true } as const;

const TARGET_SCHEMA = {
  type: "object",
  description:
    "Element target: give exactly one of ref, role, label, text, or selector. If the profile has stored secrets: a ref, or the full name.",
  properties: {
    ref: { type: "string" },
    role: { type: "string" },
    name: { type: "string" },
    label: { type: "string" },
    text: { type: "string" },
    selector: { type: "string" },
    exact: { type: "boolean" },
    nth: { type: "integer", minimum: 0 },
  },
  additionalProperties: false,
};

const CORE_TOOLS: readonly Tool[] = [
  {
    name: "runs_list",
    description: "List runs (unfinished by default, at most 20).",
    inputSchema: {
      type: "object",
      properties: {
        status: {
          type: "string",
          enum: ["queued", "running", "resting", "needs_takeover", "parked", "done", "failed", "stopped"],
        },
        active: { type: "boolean", description: "True for active runs, false for finished runs" },
        automation: { type: "string" },
        profile: { type: "string" },
        limit: { type: "integer", minimum: 1, maximum: 20 },
      },
      additionalProperties: false,
    },
    annotations: READ_ONLY,
  },
  {
    name: "runs_show",
    description: "Show one run's status, step, reason, URL, and result.",
    inputSchema: {
      type: "object",
      properties: { run: { type: "string" } },
      required: ["run"],
      additionalProperties: false,
    },
    annotations: READ_ONLY,
  },
  {
    name: "runs_wait",
    description: "Wait up to 50s for a run to finish or stop for takeover. Call again to keep waiting.",
    inputSchema: {
      type: "object",
      properties: { run: { type: "string" } },
      required: ["run"],
      additionalProperties: false,
    },
    annotations: READ_ONLY,
  },
  {
    name: "profiles_list",
    description: "List browser profiles: what each is for, whether it is busy, and whether you may only fix its waiting runs.",
    inputSchema: {
      type: "object",
      properties: { group: { type: "string" } },
      additionalProperties: false,
    },
    annotations: READ_ONLY,
  },
];

const TAKEOVER_TOOLS: readonly Tool[] = [
  {
    name: "takeover_claim",
    description: "Take control of a run (waits up to 50s if running).",
    inputSchema: {
      type: "object",
      properties: {
        run: { type: "string" },
        when: { type: "string", enum: ["step", "item", "end", "now"] },
      },
      required: ["run"],
      additionalProperties: false,
    },
    annotations: SAFE_MUTATING,
  },
  {
    name: "takeover_start",
    description: "Open a tab in a profile's browser as a manual run you control (waits up to 50s).",
    inputSchema: {
      type: "object",
      properties: {
        profile: { type: "string", description: "Chosen by its description in profiles_list; ask the person if none fits" },
        url: { type: "string" },
      },
      required: ["profile"],
      additionalProperties: false,
    },
    annotations: SAFE_MUTATING_OPEN_WORLD,
  },
  {
    name: "takeover_resume",
    description: "Hand a held or parked run back to its script (or finish a manual run).",
    inputSchema: {
      type: "object",
      properties: {
        run: { type: "string" },
        from: { type: "string", description: "Step name to resume at" },
        item: { type: "integer", minimum: 0, description: "0-based item index" },
      },
      required: ["run"],
      additionalProperties: false,
    },
    annotations: DESTRUCTIVE_OPEN_WORLD,
  },
  {
    name: "takeover_release",
    description: "Release control of a held run without resuming so someone else can take it.",
    inputSchema: {
      type: "object",
      properties: { run: { type: "string" } },
      required: ["run"],
      additionalProperties: false,
    },
    annotations: SAFE_MUTATING,
  },
  {
    name: "takeover_park",
    description: "Park a waiting run for a person to handle later (closes tab, frees browser).",
    inputSchema: {
      type: "object",
      properties: {
        run: { type: "string" },
        reason: { type: "string", maxLength: 500 },
      },
      required: ["run"],
      additionalProperties: false,
    },
    annotations: DESTRUCTIVE,
  },
  {
    name: "page_snapshot",
    description: 'Read the held run\'s page as text (shortened usable view by default; view="full" for everything).',
    inputSchema: {
      type: "object",
      properties: {
        run: { type: "string" },
        view: { type: "string", enum: ["usable", "full"] },
        changes: { type: "boolean" },
        within: { type: "string" },
      },
      required: ["run"],
      additionalProperties: false,
    },
    annotations: READ_ONLY_OPEN_WORLD,
  },
  {
    name: "page_act",
    description: "Run 1 to 20 page commands in order on a held run (stops on first error).",
    inputSchema: {
      type: "object",
      properties: {
        run: { type: "string" },
        commands: {
          type: "array",
          minItems: 1,
          maxItems: 20,
          items: {
            type: "object",
            properties: {
              kind: { type: "string", enum: ["snapshot", "click", "fill", "fillSecret", "select", "press", "goto", "upload"] },
              view: { type: "string", enum: ["usable", "full"] },
              changes: { type: "boolean" },
              within: { type: "string" },
              target: TARGET_SCHEMA,
              value: { type: "string" },
              secret: { type: "string", description: "Secret name to fill into a password field (for fillSecret)" },
              option: { type: "string" },
              key: { type: "string" },
              url: { type: "string" },
              files: { type: "array", items: { type: "string" }, minItems: 1 },
            },
            required: ["kind"],
            additionalProperties: false,
          },
        },
      },
      required: ["run", "commands"],
      additionalProperties: false,
    },
    annotations: DESTRUCTIVE_OPEN_WORLD,
  },
  {
    name: "page_screenshot",
    description: "Capture a PNG screenshot of the held run's tab, with passwords and stored secrets covered.",
    inputSchema: {
      type: "object",
      properties: {
        run: { type: "string" },
        fullPage: { type: "boolean" },
      },
      required: ["run"],
      additionalProperties: false,
    },
    annotations: READ_ONLY_OPEN_WORLD,
  },
];

export const TAKEOVER_TOOL_NAMES = new Set(TAKEOVER_TOOLS.map((t) => t.name));

/** Returns the fixed tools, omitting takeover and page tools when `noTakeover` is true. */
export function fixedTools(noTakeover = false): Tool[] {
  return noTakeover ? [...CORE_TOOLS] : [...CORE_TOOLS, ...TAKEOVER_TOOLS];
}
