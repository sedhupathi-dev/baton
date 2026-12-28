import { type ApiHarness, apiHarness, testLicenceKeys } from "@baton/server/testing";
import { afterEach, describe, expect, it } from "vitest";
import { main } from "../main.ts";

let h: ApiHarness | undefined;
afterEach(() => h?.cleanup());

describe("baton takeover-link", { timeout: 60_000 }, () => {
  it("makes, lists and revokes a link", async () => {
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
    await h.client.call("licence.set", { body: { key: keys.licence() } });
    await h.client.call("groups.create", { body: { name: "team" } });
    await h.client.call("profiles.create", { body: { name: "acct-a", group: "team" } });
    const started = await h.client.call("runs.manual", { body: { profile: "acct-a" } });
    await expect.poll(() => h?.runProcesses.runs.length, { timeout: 30_000 }).toBe(1);
    h.runProcesses.runs[0]?.emit({ type: "tab", targetId: "tab-1" });
    h.runProcesses.runs[0]?.emit({ type: "end", ending: { status: "needs_takeover", reason: "paused", error: null, state: null } });
    await expect.poll(async () => (await h?.client.call("runs.get", { params: { id: started.id } }))?.status).toBe("needs_takeover");

    expect(await run("takeover-link", started.id)).toBe(0);
    expect(out).toEqual([expect.stringMatching(/^https:\/\/baton\.example\.com\/link#[\w-]{43}$/)]);
    expect(await run("takeover-link", "list")).toBe(0);
    const id = out[1]?.split(" ")[0] ?? "";
    expect(out[1]).toContain("not used");
    expect(out.join("\n")).not.toContain("#");
    expect(await run("takeover-link", "revoke", id)).toBe(0);
    await run("takeover-link", "list");
    expect(out).toEqual(["(none)"]);
    expect(await run("takeover-link")).toBe(2);
    expect(await run("takeover-link", "revoke")).toBe(2);
  });
});
