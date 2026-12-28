import { join } from "node:path";
import { type ApiHarness, apiHarness } from "@baton/server/testing";
import type { Prompter } from "@baton/shared/terminal";
import { afterEach, describe, expect, it } from "vitest";
import { main } from "../main.ts";

let h: ApiHarness | undefined;
afterEach(() => h?.cleanup());

function makePrompter(hiddenAnswers: string[]): Prompter {
  const queue = [...hiddenAnswers];
  return {
    ask: async () => "",
    askHidden: async () => queue.shift() ?? "",
  };
}

async function runCli(harness: ApiHarness, argv: string[], opts: { interactive?: boolean; hidden?: string[]; stdin?: string } = {}) {
  const out: string[] = [];
  const err: string[] = [];
  const code = await main(argv, {
    io: { out: (l) => out.push(l), err: (l) => err.push(l) },
    env: { BATON_URL: "http://baton", BATON_TOKEN: harness.token },
    interactive: opts.interactive ?? false,
    prompter: makePrompter(opts.hidden ?? []),
    configPath: join(harness.dir, "cli.json"),
    fetch: harness.fetch,
    ...(opts.stdin !== undefined ? { readStdin: async () => opts.stdin ?? "" } : {}),
  });
  return { code, out: out.join("\n"), err: err.join("\n") };
}

describe("baton secret CLI", () => {
  it("sets via hidden prompt and --stdin, updates sites, lists own+inherited, and deletes without echoing values", async () => {
    h = await apiHarness();
    await h.client.call("groups.create", { body: { name: "team" } });
    await h.client.call("profiles.create", { body: { name: "acct-a", group: "team" } });

    // Refuses passing the secret value as a positional argument.
    const extraArg = await runCli(h, ["secret", "set", "login", "oops-in-argv"]);
    expect(extraArg.code).toBe(2);
    expect(extraArg.err).toContain("unexpected");

    // Interactive prompt without echo.
    const r1 = await runCli(h, ["secret", "set", "shared", "--site", "https://app.example.com", "--site", "http://127.0.0.1:8080"], {
      interactive: true,
      hidden: ["PROMPT_SECRET_1"],
    });
    expect(r1.code).toBe(0);
    expect(r1.out).toContain("Saved secret shared (global)");
    expect(r1.err).toContain("warning: http://127.0.0.1:8080");
    expect(r1.out).not.toContain("PROMPT_SECRET_1");
    expect(r1.err).not.toContain("PROMPT_SECRET_1");

    // --stdin for profile scope.
    const r2 = await runCli(h, ["secret", "set", "acct-pass", "--profile", "acct-a", "--site", "https://*.example.com", "--stdin"], {
      stdin: "STDIN_SECRET_2\n",
    });
    expect(r2.code).toBe(0);
    expect(r2.out).toContain("Saved secret acct-pass (profile acct-a)");
    expect(r2.out).not.toContain("STDIN_SECRET_2");

    // --sites-only updates sites without touching value.
    const r3 = await runCli(h, ["secret", "set", "acct-pass", "--profile", "acct-a", "--site", "https://app.example.com", "--sites-only"]);
    expect(r3.code).toBe(0);
    expect(r3.out).not.toContain("No sites:");

    // Saving without sites (or clearing sites with --sites-only) prints the scripts-only notice.
    const noSites = await runCli(h, ["secret", "set", "script-only", "--stdin"], { stdin: "SCRIPT_SECRET\n" });
    expect(noSites.code).toBe(0);
    expect(noSites.out).toContain("No sites: only scripts can use it.");
    const cleared = await runCli(h, ["secret", "set", "script-only", "--sites-only"]);
    expect(cleared.code).toBe(0);
    expect(cleared.out).toContain("No sites: only scripts can use it.");
    await runCli(h, ["secret", "delete", "script-only"]);

    // List for profile shows own + inherited.
    const list = await runCli(h, ["secret", "list", "--profile", "acct-a", "--json"]);
    expect(list.code).toBe(0);
    expect(list.out).not.toContain("PROMPT_SECRET_1");
    expect(list.out).not.toContain("STDIN_SECRET_2");
    const parsed = JSON.parse(list.out) as Array<{ name: string; scope: string; inherited: boolean; sites: string[] }>;
    expect(parsed.map((s) => [s.name, s.scope, s.inherited, s.sites])).toEqual([
      ["acct-pass", "profile", false, ["https://app.example.com"]],
      ["shared", "global", true, ["https://app.example.com", "http://127.0.0.1:8080"]],
    ]);

    // Human table list works too.
    const table = await runCli(h, ["secret", "list", "--profile", "acct-a"]);
    expect(table.code).toBe(0);
    expect(table.out).toContain("global (inherited)");
    expect(table.out).toContain("profile acct-a");

    // Delete.
    const del = await runCli(h, ["secret", "delete", "acct-pass", "--profile", "acct-a"]);
    expect(del.code).toBe(0);
    expect(del.out).toContain("Deleted secret acct-pass");
  });

  it("rejects non-interactive set without --stdin or --sites-only, and rejects both --group and --profile", async () => {
    h = await apiHarness();
    const noInput = await runCli(h, ["secret", "set", "pw"]);
    expect(noInput.code).toBe(2);
    expect(noInput.err).toContain("--stdin");

    const bothScopes = await runCli(h, ["secret", "list", "--group", "team", "--profile", "acct-a"]);
    expect(bothScopes.code).toBe(2);
    expect(bothScopes.err).toContain("not both");
  });
});
