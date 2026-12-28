import { type ApiHarness, apiHarness, testLicenceKeys } from "@baton/server/testing";
import { afterEach, describe, expect, it } from "vitest";
import { main } from "../main.ts";

const SLACK = "https://hooks.slack.com/services/T000/B000/abcdefghijklmnopqrstuvwx";

let h: ApiHarness | undefined;
afterEach(() => h?.cleanup());

describe("baton channel", { timeout: 60_000 }, () => {
  it("adds, lists, tests, pauses, resumes and removes, taking secrets from stdin or a hidden prompt", async () => {
    const keys = testLicenceKeys();
    h = await apiHarness({ licenceKeys: keys.publicKeys });
    const out: string[] = [];
    const err: string[] = [];
    let stdin = "";
    let interactive = false;
    const run = async (...argv: string[]) => {
      out.length = 0;
      err.length = 0;
      return main(argv, {
        io: { out: (l) => out.push(l), err: (l) => err.push(l) },
        env: { BATON_URL: "http://baton", BATON_TOKEN: h?.token },
        interactive,
        prompter: { ask: async () => "", askHidden: async () => "mail-password-1" } as never,
        configPath: `${h?.dir}/cli.json`,
        fetch: h?.fetch as typeof fetch,
        readStdin: async () => stdin,
      });
    };
    await h.client.call("licence.set", { body: { key: keys.licence() } });

    expect(await run("channel", "add", "alerts", "--kind", "slack")).toBe(2);
    expect(err.join()).toContain("--stdin");
    stdin = `${SLACK}\n`;
    expect(await run("channel", "add", "alerts", "--kind", "slack", "--stdin", "--on", "failed,done", "--takeover-link")).toBe(0);
    interactive = true;
    const mail = ["--host", "mail.example.com", "--from", "baton@example.com", "--to", "team@example.com", "--user", "baton"];
    expect(await run("channel", "add", "mail", "--kind", "email", ...mail)).toBe(0);
    expect(await run("channel", "add", "other", "--kind", "slack", "--host", "x")).toBe(2);
    expect(await run("channel", "add", "other", "--kind", "email")).toBe(2);
    expect(await run("channel", "add", "other", "--kind", "pager")).toBe(2);

    expect(await run("channel", "list")).toBe(0);
    const listed = out.join("\n");
    expect(listed).toContain("hooks.slack.com");
    expect(listed).toContain("slack (takeover links)");
    expect(listed).toContain("team@example.com");
    for (const never of ["abcdefghijklmnopqrstuvwx", "mail-password-1", "T000"]) expect(listed).not.toContain(never);

    expect(await run("channel", "test", "alerts")).toBe(0);
    expect(h.sent.map((s) => s.to)).toEqual([{ kind: "slack", webhook: SLACK }]);
    expect(await run("channel", "pause", "alerts")).toBe(0);
    await run("channel", "list");
    expect(out.join("\n")).toContain("paused");
    expect(await run("channel", "resume", "alerts")).toBe(0);
    expect(await run("channel", "remove", "alerts")).toBe(0);
    expect(await run("channel", "remove", "mail")).toBe(0);
    await run("channel", "list");
    expect(out).toEqual(["(no channels)"]);
    expect(await run("channel", "test", "alerts")).toBe(1);
  });
});
