import type { Locator } from "playwright-core";
import { describe, expect, it } from "vitest";
import { keyGap, PACES, pauseLength, TYPE_UP_TO, typeInto } from "./pace.ts";

describe("pace", () => {
  it("draws pauses from the pace's range, and now and then a think", () => {
    expect(pauseLength("normal", () => 0.5)).toBe(PACES.normal.pause[0] + 0.5 * (PACES.normal.pause[1] - PACES.normal.pause[0]));
    expect(pauseLength("careful", () => 0.01)).toBe(PACES.careful.think[0] + 0.01 * (PACES.careful.think[1] - PACES.careful.think[0]));
    for (const pace of ["brisk", "normal", "careful"] as const) {
      for (let i = 0; i < 200; i++) {
        const gap = keyGap(pace);
        expect(gap).toBeGreaterThanOrEqual(PACES[pace].key[0]);
        expect(gap).toBeLessThanOrEqual(PACES[pace].key[1]);
      }
    }
  });
  it("gets slower from brisk to careful", () => {
    expect(PACES.brisk.pause[1]).toBeLessThan(PACES.normal.pause[1]);
    expect(PACES.normal.pause[1]).toBeLessThan(PACES.careful.pause[1]);
    expect(PACES.brisk.key[1]).toBeLessThan(PACES.careful.key[1]);
  });
});

describe("typeInto", () => {
  /** A field that records what was done to it. */
  function field() {
    const did: string[] = [];
    const f = {
      fill: async (v: string) => void did.push(`fill ${JSON.stringify(v)}`),
      pressSequentially: async (v: string) => void did.push(`key ${v}`),
    };
    return { field: f as unknown as Locator, did };
  }
  it("replaces the value key by key, waiting between keys", async () => {
    const { field: f, did } = field();
    const waits: number[] = [];
    await typeInto(f, "lamp", { pace: "normal", wait: async (d) => void waits.push(d), rand: () => 0 });
    expect(did).toEqual(['fill ""', "key l", "key a", "key m", "key p"]);
    expect(waits).toEqual([70, 70, 70, 70]);
  });
  it("fills long text in one go, and clears for empty text", async () => {
    const long = "x".repeat(TYPE_UP_TO + 1);
    const a = field();
    await typeInto(a.field, long, { pace: "careful", wait: async () => {} });
    expect(a.did).toEqual(['fill ""', `fill "${long}"`]);
    const b = field();
    await typeInto(b.field, "", { pace: "careful", wait: async () => {} });
    expect(b.did).toEqual(['fill ""']);
  });
});
