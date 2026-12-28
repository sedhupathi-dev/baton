import { describe, expect, it } from "vitest";
import { between, minutes, randomInt } from "./duration.ts";

describe("random helpers", () => {
  it("pick within the range, both ends included for counts", () => {
    for (let i = 0; i < 200; i++) {
      const d = between(minutes(10), minutes(25));
      expect(d).toBeGreaterThanOrEqual(minutes(10));
      expect(d).toBeLessThanOrEqual(minutes(25));
      const n = randomInt(8, 12);
      expect(Number.isInteger(n) && n >= 8 && n <= 12).toBe(true);
    }
    expect(new Set(Array.from({ length: 400 }, () => randomInt(1, 3)))).toEqual(new Set([1, 2, 3]));
    expect(() => randomInt(1.5, 3)).toThrow(RangeError);
  });
});
