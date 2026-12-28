import { type ApiHarness, apiHarness, testLicenceKeys } from "@baton/server/testing";
import { afterEach, describe, expect, it } from "vitest";
import { main } from "../main.ts";

let h: ApiHarness | undefined;
afterEach(() => h?.cleanup());

describe("baton licence", () => {
  it("shows, saves (also from standard input) and removes the licence", async () => {
    const keys = testLicenceKeys();
    h = await apiHarness({ licenceKeys: keys.publicKeys });
    const key = keys.licence();
    const out: string[] = [];
    const err: string[] = [];
    const run = async (...argv: string[]) => {
      out.length = 0;
      err.length = 0;
      return main(argv, {
        io: { out: (l) => out.push(l), err: (l) => err.push(l) },
        env: { BATON_URL: "http://baton", BATON_TOKEN: h?.token },
        interactive: false,
        prompter: { ask: async () => "", askHidden: async () => "" } as never,
        configPath: `${h?.dir}/cli.json`,
        fetch: h?.fetch as typeof fetch,
        readStdin: async () => `${key}\n`,
      });
    };

    expect(await run("licence")).toBe(0);
    expect(out).toEqual(["No licence."]);
    await run("status");
    expect(out.join("\n")).not.toContain("licence");

    for (const argv of [
      ["licence", "set", key],
      ["licence", "set", "-"],
    ]) {
      expect(await run(...argv)).toBe(0);
      expect(out.join("\n")).toContain("Example Team");
      expect(out.join("\n")).not.toContain("BATON1");
    }
    await run("status");
    expect(out.join("\n")).toMatch(/licence +team, Example Team, until/);

    // A misplaced key isn't echoed.
    for (const argv of [
      ["licence", key],
      ["licence", "set", "x", key],
    ]) {
      expect(await run(...argv)).toBe(2);
      expect(err.join("\n")).not.toContain("BATON1");
    }
    expect(await run("licence", "set", "nonsense")).toBe(1);
    expect(err.join("\n")).toContain("licence not saved");

    expect(await run("licence", "remove")).toBe(0);
    await run("licence", "--json");
    expect(JSON.parse(out[0] ?? "")).toMatchObject({ state: "none" });
  });
});
