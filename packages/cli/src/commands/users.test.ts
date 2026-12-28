import { join } from "node:path";
import { type ApiHarness, apiHarness, TEST_PASSWORD } from "@baton/server/testing";
import { afterEach, describe, expect, it } from "vitest";
import { main } from "../main.ts";

let h: ApiHarness | undefined;
afterEach(() => h?.cleanup());

async function cli(
  harness: ApiHarness,
  argv: string[],
  {
    hidden,
    stdin,
    asked = [],
    token = harness.token,
    fetch = harness.fetch,
  }: { hidden?: string[]; stdin?: string; asked?: string[]; token?: string; fetch?: typeof globalThis.fetch } = {},
) {
  const out: string[] = [];
  const err: string[] = [];
  const code = await main(argv, {
    io: { out: (l) => out.push(l), err: (l) => err.push(l) },
    env: { BATON_URL: "http://baton", BATON_TOKEN: token },
    interactive: hidden !== undefined,
    prompter: {
      ask: async (question) => {
        asked.push(question);
        return "olive";
      },
      askHidden: async (question) => {
        asked.push(question);
        return hidden?.shift() ?? "";
      },
    },
    configPath: join(harness.dir, "cli.json"),
    fetch,
    ...(stdin !== undefined ? { readStdin: async () => stdin } : {}),
  });
  return { code, out: out.join("\n"), err: err.join("\n") };
}

describe("baton user", { timeout: 60_000 }, () => {
  it("adds, lists, changes and deletes users, taking passwords only from the terminal or standard input", async () => {
    h = await apiHarness();
    await h.licensed();

    const inArgs = await cli(h, ["user", "add", "olive", "operator", "a-password-in-argv"]);
    expect(inArgs.code).toBe(2);
    expect((await cli(h, ["user", "add", "olive", "boss"])).code).toBe(2);
    expect((await cli(h, ["user", "add", "olive", "operator"])).err).toContain("standard input");
    const differ = await cli(h, ["user", "add", "olive", "operator"], { hidden: ["a made up password", "a made up passwork"] });
    expect(differ.err).toContain("differ");

    const added = await cli(h, ["user", "add", "olive", "operator"], { stdin: "a made up password\n" });
    expect(added).toMatchObject({ code: 0, out: "Added olive (operator)." });
    await h.auth.signIn("olive", "a made up password");

    expect((await cli(h, ["user", "role", "olive", "developer"])).out).toBe("olive is now developer.");
    expect((await cli(h, ["user", "disable", "olive"])).out).toBe("olive is disabled.");
    expect((await cli(h, ["user", "list"])).out).toMatch(/olive\s+developer\s+disabled/);
    expect((await cli(h, ["user", "enable", "olive"])).out).toBe("olive is enabled.");
    const changed = await cli(h, ["user", "password", "olive"], { hidden: ["another made up one", "another made up one"] });
    expect(changed.code).toBe(0);
    expect(changed.out + changed.err).not.toContain("made up one");
    await h.auth.signIn("olive", "another made up one");

    // One's own needs the current one.
    const admin = await h.auth.signIn("admin", TEST_PASSWORD);
    const { token } = await h.auth.createToken("laptop", { userId: admin.id });
    const own = await cli(h, ["user", "password", "admin"], { token, stdin: "not the password\na brand new password\n" });
    expect(own.err).toContain("the current password is wrong");

    expect((await cli(h, ["user", "delete", "olive"])).out).toBe("Deleted olive.");
    expect((await cli(h, ["user", "delete", "admin"])).err).toContain("last admin");
  });

  it("asks for a name at login when there is more than one user", async () => {
    h = await apiHarness();
    await h.licensed();
    await h.users.create({ name: "olive", role: "developer", password: "a made up password" });
    await h.client.call("settings.patch", { body: { set: { remoteApi: true } } });
    const asked: string[] = [];
    // As from another machine: not through the local socket.
    const app = h.app;
    const fetch: typeof globalThis.fetch = async (input, init) => app.request(String(input), init);
    const login = await cli(h, ["login", "--url", "http://baton"], { hidden: ["a made up password"], asked, fetch });
    expect(login).toMatchObject({ code: 0, out: "Signed in to http://baton." });
    expect(asked).toEqual(["Password for http://baton:", "Your user name:"]);
  });
});
