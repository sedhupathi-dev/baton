import { randomBytes } from "node:crypto";
import { describe, expect, it } from "vitest";
import { z } from "zod";
import { hideSealed, openedValues, openInput, sealedPaths, sealInput, sensitivePaths, usesReservedKey } from "./sealed-input.ts";

const key = randomBytes(32);
const mark = <S extends z.ZodType>(s: S) => s.meta({ sensitive: true });
const json = (s: z.ZodType) => s.toJSONSchema({ io: "input", unrepresentable: "any" });
const schema = json(
  z.object({
    name: z.string(),
    password: mark(z.string()),
    pin: mark(z.number()).optional(),
    login: mark(z.object({ user: z.string(), code: z.string() })).nullable(),
    list: z.array(z.object({ token: mark(z.string()), label: z.string() })).default([]),
    byName: z.record(z.string(), mark(z.string())).optional(),
    either: z.union([z.object({ kind: z.literal("a"), value: mark(z.string()) }), z.object({ kind: z.literal("b"), value: z.string() })]),
  }),
);
const input = {
  name: "Desk lamp",
  password: "made-up-password",
  pin: 482913,
  login: { user: "acct-a", code: "made-up-code" },
  list: [{ token: "made-up-token", label: "one" }],
  byName: { x: "made-up-entry" },
  either: { kind: "b", value: "made-up-either" },
};
const secrets = ["made-up-password", "482913", "made-up-code", "made-up-token", "made-up-entry", "made-up-either"];

describe("sealed input", () => {
  it("encrypts every marked value, and opens to the same input", () => {
    const stored = sealInput(input, schema, key, "run-1");
    const text = JSON.stringify(stored);
    for (const s of secrets) expect(text).not.toContain(s);
    expect(text).toContain("Desk lamp");
    expect(openInput(stored, key, "run-1")).toEqual(input);
    expect(openedValues(stored, key, "run-1").sort()).toEqual([...secrets, "acct-a"].sort());
    expect(hideSealed(stored)).toEqual({
      name: "Desk lamp",
      password: "[sensitive]",
      pin: "[sensitive]",
      login: "[sensitive]",
      list: [{ token: "[sensitive]", label: "one" }],
      byName: { x: "[sensitive]" },
      either: { kind: "b", value: "[sensitive]" },
    });
  });

  it("opens a value only in its own run and place, with its own key", () => {
    const stored = sealInput(input, schema, key, "run-1") as typeof input;
    expect(() => openInput(stored, key, "run-2")).toThrow(/can't be decrypted/);
    expect(() => openInput({ ...stored, name: stored.password }, key, "run-1")).toThrow(/can't be decrypted/);
    expect(() => openInput(stored, randomBytes(32), "run-1")).toThrow(/another secret key/);
  });

  it("encrypts a value of another shape than the schema's, and fields it doesn't name next to marked ones", () => {
    const s = json(z.object({ login: z.object({ password: mark(z.string()) }) }));
    for (const odd of ["made-up", { login: "made-up" }, { login: ["made-up"] }, { login: { pasword: "made-up" } }, { logn: "made-up" }]) {
      const stored = sealInput(odd, s, key, "r");
      expect(JSON.stringify(stored)).not.toContain('"made-up"');
      expect(openInput(stored, key, "r")).toEqual(odd);
    }
  });

  it("encrypts a misspelled field next to marked ones, also where the object takes other fields", () => {
    const fields = { password: mark(z.string()), user: z.string() };
    for (const login of [z.looseObject(fields), z.object(fields).catchall(z.string()), z.object(fields).catchall(z.unknown())]) {
      const s = json(z.object({ login }));
      const value = { login: { user: "acct-a", password: "made-up", passwrd: "made-up-typo" } };
      const stored = sealInput(value, s, key, "r");
      expect(JSON.stringify(stored)).not.toContain("made-up");
      expect(hideSealed(stored)).toEqual({ login: { user: "acct-a", password: "[sensitive]", passwrd: "[sensitive]" } });
      expect(openInput(stored, key, "r")).toEqual(value);
    }
  });

  it("keeps other fields readable where no field is marked, and follows records", () => {
    const s = json(
      z.object({
        pin: mark(z.string()),
        loose: z.looseObject({ a: z.string() }),
        plain: z.record(z.string(), z.string()),
        hidden: z.record(z.string(), mark(z.string())),
        deep: z.record(z.string(), z.object({ pin: mark(z.string()), label: z.string() })),
      }),
    );
    const value = {
      pin: "made-up-pin",
      loose: { a: "one", b: "two" },
      plain: { x: "three" },
      hidden: { y: "made-up-entry" },
      deep: { z: { pin: "made-up-deep", label: "four" } },
    };
    const stored = sealInput(value, s, key, "r");
    expect(hideSealed(stored)).toEqual({
      ...value,
      pin: "[sensitive]",
      hidden: { y: "[sensitive]" },
      deep: { z: { pin: "[sensitive]", label: "four" } },
    });
    expect(openInput(stored, key, "r")).toEqual(value);
  });

  it("encrypts what's past the end of a tuple with a marked element", () => {
    const s = json(z.object({ pair: z.tuple([z.string(), mark(z.string())]) }));
    const stored = sealInput({ pair: ["a", "made-up", "made-up-extra"] }, s, key, "r");
    expect(JSON.stringify(stored)).not.toContain("made-up");
  });

  it("leaves an input without marks as it is", () => {
    const s = json(z.object({ a: z.string() }));
    expect(sensitivePaths(s)).toEqual([]);
    expect(sealInput({ a: "x", b: 1 }, s, key, "r")).toEqual({ a: "x", b: 1 });
    expect(sealInput({ a: "x" }, null, key, "r")).toEqual({ a: "x" });
  });

  it("encrypts the places asked for, whatever the schema says now", () => {
    const stored = sealInput(input, schema, key, "run-1");
    const again = sealInput(input, json(z.object({})), key, "run-2", sealedPaths(stored));
    expect(sealedPaths(again)).toEqual(sealedPaths(stored));
    expect(openInput(again, key, "run-2")).toEqual(input);
  });

  it("refuses a schema it can't follow", () => {
    expect(() => sensitivePaths({ $ref: "https://app.example.com/schema" })).toThrow(/can't be read/);
    expect(() => sensitivePaths({ $ref: "#/$defs/missing" })).toThrow(/can't be read/);
  });

  it("finds the key only baton may use", () => {
    expect(usesReservedKey({ a: [{ $baton: "sealed" }] })).toBe(true);
    expect(usesReservedKey({ a: ["$baton"] })).toBe(false);
  });
});
