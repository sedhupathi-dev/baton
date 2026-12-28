import type { Automation } from "@baton/shared";
import { describe, expect, it } from "vitest";
import {
  automationToolName,
  buildAutomationTool,
  formatToolDescription,
  MAX_DESCRIPTION_LENGTH,
  MAX_TOOL_NAME_LENGTH,
  mapAutomationToolNames,
  rewriteNestedSchema,
} from "./schema.ts";

function makeAutomation(name: string, overrides: Partial<NonNullable<Automation["info"]>> | null = {}): Automation {
  return {
    name,
    path: `/automations/${name}.ts`,
    addedAt: "2026-12-26T00:00:00.000Z",
    loadedAt: "2026-12-26T00:00:00.000Z",
    error: overrides === null ? "failed to load" : null,
    info:
      overrides === null
        ? null
        : {
            name,
            describe: "Uploads items to the example site",
            sites: [],
            start: "open",
            steps: [{ name: "open", describe: null, once: false }],
            actions: [],
            hooks: [],
            screens: [],
            pace: "normal",
            networkRetry: true,
            items: false,
            inputSchema: null,
            ...overrides,
          },
  };
}

describe("automationToolName", () => {
  it("keeps dashes for normal names", () => {
    expect(automationToolName("upload-listing")).toBe("run_upload-listing");
  });

  it("caps long names at 64 chars with a deterministic hash suffix", () => {
    const longA = `${"very-long-automation-name-".repeat(4)}alpha`;
    const longB = `${"very-long-automation-name-".repeat(4)}beta`;
    const nameA = automationToolName(longA);
    const nameB = automationToolName(longB);

    expect(nameA.length).toBeLessThanOrEqual(MAX_TOOL_NAME_LENGTH);
    expect(nameB.length).toBeLessThanOrEqual(MAX_TOOL_NAME_LENGTH);
    expect(nameA).toMatch(/^run_.*-[0-9a-f]{8}$/);
    expect(nameA).not.toBe(nameB);
    expect(automationToolName(longA)).toBe(nameA);
  });
});

describe("mapAutomationToolNames", () => {
  it("leaves out automations that failed to load", () => {
    const mapped = mapAutomationToolNames([makeAutomation("good"), makeAutomation("broken", null)]);
    expect([...mapped.keys()]).toEqual(["run_good"]);
  });

  it("maps long names with shared prefixes without clashing", () => {
    const prefix = "a".repeat(70);
    const mapped = mapAutomationToolNames([makeAutomation(`${prefix}-1`), makeAutomation(`${prefix}-2`)]);
    expect(mapped.size).toBe(2);
    for (const toolName of mapped.keys()) {
      expect(toolName.length).toBeLessThanOrEqual(MAX_TOOL_NAME_LENGTH);
    }
  });
});

describe("formatToolDescription", () => {
  it("collapses whitespace to one line and caps at 300 chars", () => {
    expect(formatToolDescription("demo", "Line one\n  line\ttwo")).toBe("Line one line two");
    expect(formatToolDescription("demo", null)).toBe("Run the demo automation.");
    const long = "x".repeat(350);
    const out = formatToolDescription("demo", long);
    expect(out.length).toBeLessThanOrEqual(MAX_DESCRIPTION_LENGTH);
    expect(out.endsWith("…")).toBe(true);
  });
});

describe("rewriteNestedSchema", () => {
  it("rewrites #/$defs, #/definitions, and root # references and strips top-level $schema", () => {
    const original = {
      $schema: "https://json-schema.org/draft/2020-12/schema",
      type: "object",
      $defs: {
        Item: {
          type: "object",
          properties: {
            title: { type: "string" },
            parent: { $ref: "#" },
          },
        },
      },
      definitions: {
        Tag: { type: "string" },
      },
      properties: {
        items: { type: "array", items: { $ref: "#/$defs/Item" } },
        tag: { $ref: "#/definitions/Tag" },
        external: { $ref: "https://example.com/schema.json" },
      },
      required: ["items"],
    };

    const rewritten = rewriteNestedSchema(original) as Record<string, unknown>;
    expect(rewritten.$schema).toBeUndefined();
    expect(rewritten).toMatchObject({
      $defs: {
        Item: {
          properties: {
            parent: { $ref: "#/properties/input" },
          },
        },
      },
      properties: {
        items: { items: { $ref: "#/properties/input/$defs/Item" } },
        tag: { $ref: "#/properties/input/definitions/Tag" },
        external: { $ref: "https://example.com/schema.json" },
      },
    });
    // Original is not mutated.
    expect(original.$schema).toBe("https://json-schema.org/draft/2020-12/schema");
  });
});

describe("buildAutomationTool", () => {
  it("builds inputSchema with nested input and optional requestKey", () => {
    const auto = makeAutomation("upload-listing", {
      inputSchema: {
        $schema: "https://json-schema.org/draft/2020-12/schema",
        type: "object",
        $defs: { Row: { type: "string" } },
        properties: { row: { $ref: "#/$defs/Row" } },
        required: ["row"],
      },
    });
    const tool = buildAutomationTool("run_upload-listing", auto);
    expect(tool.name).toBe("run_upload-listing");
    expect(tool.inputSchema.required).toEqual(["profile", "input"]);
    expect(tool.annotations).toEqual({ readOnlyHint: false, destructiveHint: true, openWorldHint: true });
    expect(tool.inputSchema.properties).toMatchObject({
      input: {
        properties: {
          row: { $ref: "#/properties/input/$defs/Row" },
        },
      },
    });
  });

  it("allows any input when inputSchema is null", () => {
    const auto = makeAutomation("no-schema", { inputSchema: null });
    const tool = buildAutomationTool("run_no-schema", auto);
    expect(tool.inputSchema.required).toEqual(["profile"]);
    expect((tool.inputSchema.properties as Record<string, unknown>).input).toEqual({});
  });
});
