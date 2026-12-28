import { readFile, stat } from "node:fs/promises";
import { join } from "node:path";
import { type ApiHarness, apiHarness, testLicenceKeys } from "@baton/server/testing";
import { afterEach, describe, expect, it } from "vitest";
import { main } from "../main.ts";

let h: ApiHarness | undefined;
afterEach(() => h?.cleanup());

describe("baton audit", { timeout: 60_000 }, () => {
  it("lists, exports and checks the log", async () => {
    const keys = testLicenceKeys();
    h = await apiHarness({ licenceKeys: keys.publicKeys });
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
        readStdin: async () => "",
      });
    };

    expect(await run("audit")).toBe(1);
    expect(err.join()).toContain("team licence");
    await h.client.call("licence.set", { body: { key: keys.licence() } });
    await h.client.call("groups.create", { body: { name: "team" } });
    await h.client.call("tokens.create", { body: { name: "two\nlines" } });

    for (const argv of [["audit"], ["audit", "list"]]) {
      expect(await run(...argv, "--action", "group.create")).toBe(0);
      expect(out).toHaveLength(2);
      expect(out[1]).toMatch(/token:test +group\.create +team/);
    }
    await run("audit", "--action", "token.create", "--limit", "1");
    expect(out[1]).toContain("two�lines");
    expect(out.at(-1)).toMatch(/--before \d+/);
    await run("audit", "--action", "nothing.done");
    expect(out).toEqual(["No entries."]);
    expect(await run("audit", "lsit")).toBe(2);

    expect(await run("audit", "export", "--action", "group.create")).toBe(0);
    expect(JSON.parse(out.join("\n"))).toMatchObject({ target: "team", prevHash: expect.any(String) });
    const file = join(h.dir, "audit.csv");
    expect(await run("audit", "export", "--format", "csv", "--out", file)).toBe(0);
    expect(await readFile(file, "utf8")).toContain("id,at,user,via");
    expect((await stat(file)).mode & 0o777).toBe(0o600);
    expect(await run("audit", "export", "--out", file)).toBe(1);
    expect(await run("audit", "export", "--format", "xml")).toBe(2);

    // A download that breaks off is a failure, and leaves no file.
    const real = h.fetch;
    h.fetch = async () =>
      new Response(
        new ReadableStream({
          pull(c) {
            c.error(new TypeError("terminated"));
          },
        }),
      );
    const half = join(h.dir, "half.jsonl");
    expect(await run("audit", "export", "--out", half)).toBe(1);
    expect(err.join()).toContain("broke off before the end");
    await expect(stat(half)).rejects.toThrow("ENOENT");
    h.fetch = real;

    expect(await run("audit", "check")).toBe(0);
    expect(out.join("\n")).toMatch(/last hash +[0-9a-f]{64}/);
    await h.db.updateTable("audit").set({ target: "other" }).where("action", "=", "group.create").execute();
    expect(await run("audit", "check")).toBe(1);
    expect(out.join()).toContain("broken at entry 4");
  });
});
