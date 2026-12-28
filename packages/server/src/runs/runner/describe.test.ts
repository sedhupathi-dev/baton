import { type Automation, defineAutomation, sensitive } from "@baton/sdk";
import { describe, expect, it } from "vitest";
import { z } from "zod";
import { sensitivePaths } from "../../secrets/sealed-input.ts";
import { describeAutomation } from "./describe.ts";

const of = (input: z.ZodType) => {
  const automation = defineAutomation({ name: "upload-listing", input, start: "open", steps: { open: async () => "done" } });
  return describeAutomation(automation as unknown as Automation);
};
const pathsOf = (input: z.ZodType) => sensitivePaths(of(input).inputSchema).map((p) => p.join("."));
const text = () => sensitive(z.string());

describe("sensitive() inputs in the input's JSON Schema", () => {
  it("keeps the mark in every kind of nesting", () => {
    const input = z.object({
      plain: z.string(),
      text: text(),
      checked: text().min(4).describe("a code"),
      marked: z.string().min(1).meta({ sensitive: true }),
      number: sensitive(z.number()),
      whole: sensitive(z.object({ a: z.string() })),
      optional: text().optional(),
      nullable: text().nullable(),
      fallback: text().default("x"),
      outside: sensitive(z.string().optional()),
      list: z.array(text()),
      pair: z.tuple([z.string(), text()]),
      byName: z.record(z.string(), text()),
      nested: z.object({ deeper: z.object({ pin: text() }) }),
      either: z.union([z.object({ token: text() }), z.object({ other: z.string() })]),
      both: z.intersection(z.object({ one: text() }), z.object({ two: z.string() })),
      after: text().transform((s) => s.length),
      before: z.preprocess((v) => v, text()),
    });
    expect(pathsOf(input).sort()).toEqual(
      [
        "text",
        "checked",
        "marked",
        "number",
        "whole",
        "optional",
        "nullable",
        "fallback",
        "outside",
        "list.*",
        "pair.1",
        "byName.*",
        "nested.deeper.pin",
        "either.token",
        "both.one",
        "after",
        "before",
      ].sort(),
    );
  });

  it("follows a schema that refers to itself", () => {
    const Node: z.ZodType = z.lazy(() => z.object({ pin: text(), next: Node.optional() }));
    expect(pathsOf(z.object({ head: Node }))).toContain("head.pin");
  });

  it("refuses an input whose mark would be lost", () => {
    expect(() => of(z.object({ pin: z.string().pipe(text()) }))).toThrow(/sensitive\(\).*couldn't protect/);
    expect(() => of(z.object({ set: z.set(text()) }))).toThrow(/sensitive\(\)/);
    expect(() => of(z.object({ map: z.map(z.string(), text()) }))).toThrow(/sensitive\(\)/);
  });

  it("refuses an input with a mark and no JSON Schema form", () => {
    const input = z.object({ pin: text() });
    input.toJSONSchema = () => {
      throw new Error("Transforms cannot be represented");
    };
    expect(() => of(input)).toThrow(/no JSON Schema form \(Transforms cannot be represented\)/);
  });

  it("still takes an input without marks that has no JSON Schema form", () => {
    const input = z.object({ a: z.string() });
    input.toJSONSchema = () => {
      throw new Error("no");
    };
    expect(of(input).inputSchema).toBeNull();
  });
});
