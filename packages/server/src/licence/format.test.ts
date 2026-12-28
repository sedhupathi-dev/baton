import { describe, expect, it } from "vitest";
import { testLicenceKeys } from "../testing/licence-keys.ts";
import { parseLicenceKey } from "./format.ts";

const keys = testLicenceKeys();
const reasonOf = (text: string, publicKeys = keys.publicKeys) => {
  const r = parseLicenceKey(text, publicKeys);
  return r.ok ? null : r.reason;
};

describe("parseLicenceKey", () => {
  it("reads a valid key, with spaces and a newline around it", () => {
    expect(parseLicenceKey(`  ${keys.licence()}\n`, keys.publicKeys)).toEqual({ ok: true, payload: keys.payload() });
  });

  it("refuses every changed byte, without throwing", () => {
    const key = keys.licence();
    for (let i = 0; i < key.length; i++) {
      // A neighbour in the base64url alphabet (the last character's spare bits), then other kinds of byte.
      const near = String.fromCharCode(key.charCodeAt(i) ^ 1);
      for (const c of [near, "A", "z", "_", ".", "=", "+", " ", "\n", "é", "\0"]) {
        if (c === key[i]) continue;
        const changed = key.slice(0, i) + c + key.slice(i + 1);
        // Spaces around a key are fine, so a change that only adds one there leaves less of the key.
        expect(parseLicenceKey(changed, keys.publicKeys).ok, `byte ${i} as ${JSON.stringify(c)}`).toBe(false);
      }
    }
  });

  it("has a clear reason for each kind of refusal", () => {
    const key = keys.licence();
    const other = testLicenceKeys();
    expect(reasonOf(key, other.publicKeys)).toMatch(/signature doesn't match/);
    expect(reasonOf(keys.licence({ keyId: "unknown-key" }))).toMatch(/key id/);
    expect(reasonOf(key.replace("BATON1", "BATON2"))).toMatch(/another version/);
    expect(reasonOf("hello")).toMatch(/isn't a Baton licence key/);
    expect(reasonOf(key.slice(0, -10))).toMatch(/incomplete or was changed/);
    expect(reasonOf(`${key}.x`)).toMatch(/incomplete or was changed/);
    expect(reasonOf(keys.signText("not json"))).toMatch(/aren't readable/);
    expect(reasonOf(keys.signText("null"))).toMatch(/expects/);
    expect(reasonOf(keys.licence({ seats: 0 }))).toContain("(seats)");
    expect(reasonOf(keys.licence({ holder: "x".repeat(201) }))).toContain("(holder)");
    expect(reasonOf(keys.licence({ graceDays: 91 }))).toContain("(graceDays)");
    expect(reasonOf(keys.licence({ expiresAt: "2027-11-01" }))).toContain("(expiresAt)");
    expect(reasonOf(`${key}${"A".repeat(5000)}`)).toMatch(/too long/);
    expect(reasonOf(key, [])).toMatch(/no public key/);
  });

  it("refuses extra fields without quoting them", () => {
    const reason = reasonOf(keys.signText(JSON.stringify({ ...keys.payload(), hiddenField: 1 })));
    expect(reason).toMatch(/unknown fields/);
    expect(reason).not.toContain("hiddenField");
  });
});
