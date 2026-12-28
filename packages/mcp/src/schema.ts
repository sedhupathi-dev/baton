import { createHash } from "node:crypto";
import type { Automation } from "@baton/shared";
import type { JSONObject, Tool } from "@modelcontextprotocol/server";

export const MAX_TOOL_NAME_LENGTH = 64;
export const MAX_DESCRIPTION_LENGTH = 300;
const TOOL_PREFIX = "run_";
const HASH_LENGTH = 8;

/** Short deterministic hex hash of a full automation name, used when `run_<name>` exceeds 64 chars. */
function shortHash(value: string): string {
  return createHash("sha256").update(value).digest("hex").slice(0, HASH_LENGTH);
}

/**
 * MCP tool name for an automation: `run_<name>` keeping `-`.
 * Names longer than 64 characters are truncated and suffixed with `-<8-char hash>` of the full name.
 */
export function automationToolName(automationName: string): string {
  const full = `${TOOL_PREFIX}${automationName}`;
  if (full.length <= MAX_TOOL_NAME_LENGTH) return full;
  const hash = shortHash(automationName);
  const maxBase = MAX_TOOL_NAME_LENGTH - TOOL_PREFIX.length - 1 - hash.length;
  const trimmed = automationName.slice(0, maxBase).replace(/-+$/, "");
  return `${TOOL_PREFIX}${trimmed}-${hash}`;
}

/**
 * Assigns unique MCP tool names for a list of loaded automations, disambiguating any rare clash
 * deterministically while keeping names within 64 characters.
 */
export function mapAutomationToolNames(automations: readonly Automation[]): Map<string, Automation> {
  const byToolName = new Map<string, Automation>();
  for (const automation of automations) {
    if (!automation.info) continue;
    let candidate = automationToolName(automation.name);
    if (byToolName.has(candidate)) {
      let attempt = 2;
      while (byToolName.has(candidate)) {
        const hash = shortHash(`${automation.name}#${attempt}`);
        const maxBase = MAX_TOOL_NAME_LENGTH - TOOL_PREFIX.length - 1 - hash.length;
        const trimmed = automation.name.slice(0, maxBase).replace(/-+$/, "");
        candidate = `${TOOL_PREFIX}${trimmed}-${hash}`;
        attempt += 1;
      }
    }
    byToolName.set(candidate, automation);
  }
  return byToolName;
}

/** Collapses an automation's description to one line of at most 300 characters. */
export function formatToolDescription(automationName: string, describe: string | null): string {
  const collapsed = (describe ?? "").replace(/\s+/g, " ").trim();
  const base = collapsed || `Run the ${automationName} automation.`;
  if (base.length <= MAX_DESCRIPTION_LENGTH) return base;
  return `${base.slice(0, MAX_DESCRIPTION_LENGTH - 1).trimEnd()}…`;
}

/**
 * Deep-clones a JSON Schema value and rewrites internal JSON Pointer `$ref`s (`#`, `#/$defs/…`,
 * `#/definitions/…`, `#/…`) so they still resolve once the schema is nested at `prefix` (e.g.
 * `#/properties/input`). Drops top-level `$schema` from the nested subschema.
 */
export function rewriteNestedSchema(schema: unknown, prefix = "#/properties/input", isRoot = true): unknown {
  if (Array.isArray(schema)) {
    return schema.map((item) => rewriteNestedSchema(item, prefix, false));
  }
  if (schema === null || typeof schema !== "object") {
    return schema;
  }
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(schema as Record<string, unknown>)) {
    if (isRoot && key === "$schema") continue;
    if (key === "$ref" && typeof value === "string") {
      if (value === "#") out[key] = prefix;
      else if (value.startsWith("#/")) out[key] = `${prefix}${value.slice(1)}`;
      else out[key] = value;
    } else {
      out[key] = rewriteNestedSchema(value, prefix, false);
    }
  }
  return out;
}

/** Builds the MCP `Tool` definition for a single loaded automation. */
export function buildAutomationTool(toolName: string, automation: Automation): Tool {
  const info = automation.info;
  if (!info) throw new Error(`automation "${automation.name}" is not loaded`);
  const nestedInput = info.inputSchema !== null ? rewriteNestedSchema(info.inputSchema, "#/properties/input") : {};
  const required = info.inputSchema !== null ? ["profile", "input"] : ["profile"];
  return {
    name: toolName,
    description: formatToolDescription(automation.name, info.describe),
    inputSchema: {
      type: "object",
      properties: {
        profile: { type: "string", description: "Profile name" },
        input: nestedInput as JSONObject,
        requestKey: { type: "string", description: "Idempotency key so retries don't start twice" },
      },
      required,
      additionalProperties: false,
    },
    annotations: {
      readOnlyHint: false,
      destructiveHint: true,
      openWorldHint: true,
    },
  };
}
