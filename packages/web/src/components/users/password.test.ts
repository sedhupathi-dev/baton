import { describe, expect, it } from "vitest";
import { makePassword } from "./password.ts";

describe("makePassword", () => {
  it("makes 20 characters that can't be mistaken for one another, different each time", () => {
    const made = Array.from({ length: 50 }, () => makePassword());
    for (const password of made) expect(password).toMatch(/^[a-km-np-zA-HJ-NP-Z2-9]{20}$/);
    expect(new Set(made).size).toBe(50);
  });

  it("draws again instead of favouring the first letters", () => {
    let calls = 0;
    const password = makePassword((bytes) => bytes.fill(calls++ === 0 ? 255 : 0));
    expect(password).toBe("a".repeat(20));
    expect(calls).toBe(2);
  });
});
