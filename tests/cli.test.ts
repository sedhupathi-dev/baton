/**
 * The CLI against the real API: each command goes through the server's routes and services (in-process, on an
 * in-memory database, as if over the local socket), so these check what a command does, not only what it sends.
 */
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { main } from "@baton/cli";
import { type ApiHarness, apiHarness, sampleInfo } from "@baton/server/testing";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

let h: ApiHarness;
let out: string[];
let err: string[];

beforeEach(async () => {
  h = await apiHarness();
  out = [];
  err = [];
});
afterEach(async () => {
  await h.cleanup();
});

/** Runs `baton …` against the harness; the exit code, with what it printed in `out` and `err`. */
function baton(argv: string[], signal?: AbortSignal, env: Record<string, string> = {}) {
  out = [];
  err = [];
  return main(argv, {
    io: { out: (l) => out.push(l), err: (l) => err.push(l) },
    env: { BATON_URL: "http://baton", BATON_TOKEN: h.token, BATON_HOME: h.dir, ...env },
    interactive: false,
    prompter: { ask: async () => "", askHidden: async () => "" },
    configPath: join(h.dir, "cli.json"),
    fetch: h.fetch,
    ...(signal ? { signal } : {}),
  });
}
const printed = () => out.join("\n");
const json = <T>() => JSON.parse(printed()) as T;

describe("settings", () => {
  it("sets, shows and unsets global settings", async () => {
    expect(await baton(["config", "set", "maxBrowsers=3", "idleCloseMin=5"])).toBe(0);
    expect((await h.client.call("settings.get")).stored).toMatchObject({ maxBrowsers: 3, idleCloseMin: 5 });
    expect(await baton(["config", "get"])).toBe(0);
    expect(printed()).toMatch(/maxBrowsers\s+3/);
    expect(await baton(["config", "unset", "idleCloseMin"])).toBe(0);
    expect((await h.client.call("settings.get")).stored).not.toHaveProperty("idleCloseMin");
  });
  it("refuses a value of the wrong type with exit code 2, sending nothing", async () => {
    expect(await baton(["config", "set", "maxBrowsers=lots"])).toBe(2);
    expect(err.join("\n")).toMatch(/maxBrowsers/);
    expect((await h.client.call("settings.get")).stored).not.toHaveProperty("maxBrowsers");
  });
});

describe("groups and profiles", () => {
  it("creates, changes and deletes a group", async () => {
    expect(await baton(["group", "create", "team", "idleCloseMin=20"])).toBe(0);
    expect(await baton(["group", "list"])).toBe(0);
    expect(printed()).toMatch(/team/);
    expect(await baton(["group", "set", "team", "defaultPriority=5"])).toBe(0);
    expect(await baton(["group", "show", "team", "--json"])).toBe(0);
    expect(json<{ settings: object }>().settings).toEqual({ idleCloseMin: 20, defaultPriority: 5 });
    expect(await baton(["group", "unset", "team", "idleCloseMin"])).toBe(0);
    expect((await h.client.call("groups.get", { params: { name: "team" } })).settings).toEqual({ defaultPriority: 5 });
    expect(await baton(["group", "delete", "team"])).toBe(0);
    expect(await h.client.call("groups.list")).toEqual([]);
  });
  it("won't delete a group that still has profiles", async () => {
    await baton(["group", "create", "team"]);
    await baton(["profile", "create", "acct-a", "--group", "team"]);
    expect(await baton(["group", "delete", "team"])).toBe(1);
    expect(err.join("\n")).toMatch(/profile/);
  });
  it("creates, changes, moves, deletes and restores a profile", async () => {
    await baton(["group", "create", "team"]);
    await baton(["group", "create", "other"]);
    expect(await baton(["profile", "create", "acct-a", "--group", "team", "takeoverTimeoutMin=45"])).toBe(0);
    expect(await baton(["profile", "list", "--group", "team"])).toBe(0);
    expect(printed()).toMatch(/acct-a/);
    expect(await baton(["profile", "set", "acct-a", "defaultPriority=3"])).toBe(0);
    expect(await baton(["profile", "show", "acct-a"])).toBe(0);
    expect(printed()).toMatch(/takeoverTimeoutMin\s+45\s+profile/);
    expect(await baton(["profile", "unset", "acct-a", "takeoverTimeoutMin"])).toBe(0);
    expect(await baton(["profile", "move", "acct-a", "other"])).toBe(0);
    expect((await h.client.call("profiles.get", { params: { name: "acct-a" } })).group).toBe("other");

    expect(await baton(["profile", "delete", "acct-a"])).toBe(0);
    expect(await h.client.call("profiles.list")).toEqual([]);
    expect(await baton(["trash", "list", "--json"])).toBe(0);
    const [item] = json<{ id: string; profile: string }[]>();
    expect(item?.profile).toBe("acct-a");
    expect(await baton(["trash", "restore", item?.id ?? ""])).toBe(0);
    expect((await h.client.call("profiles.list")).map((p) => p.name)).toEqual(["acct-a"]);

    await baton(["profile", "delete", "acct-a"]);
    const [again] = await h.client.call("trash.list");
    expect(await baton(["trash", "delete", again?.id ?? ""])).toBe(0);
    await baton(["profile", "create", "acct-b", "--group", "team"]);
    await baton(["profile", "delete", "acct-b"]);
    expect(await baton(["trash", "empty"])).toBe(0);
    expect(await h.client.call("trash.list")).toEqual([]);
  });
});

describe("tokens", () => {
  it("makes a token shown once, lists it and revokes it", async () => {
    expect(await baton(["token", "create", "agent", "--json"])).toBe(0);
    const made = json<{ id: string; token: string }>();
    expect(made.token).toMatch(/^bt_/);
    expect(await baton(["token", "list"])).toBe(0);
    expect(printed()).toMatch(/agent/);
    expect(printed()).not.toContain(made.token);
    expect(await baton(["token", "revoke", made.id])).toBe(0);
    expect((await h.client.call("tokens.list")).map((t) => t.name)).not.toContain("agent");
  });
});

describe("hooks", () => {
  it("adds a command hook and a webhook, lists and removes them", async () => {
    expect(await baton(["hook", "add", "--on", "run.needs_takeover,run.done", "--command", "my-agent --quiet"])).toBe(0);
    expect(await baton(["hook", "add", "--on", "run.failed", "--webhook", "http://192.168.0.20:9000/baton"])).toBe(0);
    expect(await baton(["hook", "list", "--json"])).toBe(0);
    const hooks = json<{ id: string; on: string[]; command?: string; webhook?: string }[]>();
    expect(hooks).toMatchObject([
      { on: ["run.needs_takeover", "run.done"], command: "my-agent --quiet" },
      { on: ["run.failed"], webhook: "http://192.168.0.20:9000/baton" },
    ]);
    expect(await baton(["hook", "remove", hooks[0]?.id ?? ""])).toBe(0);
    expect((await h.client.call("hooks.list")).map((x) => x.on)).toEqual([["run.failed"]]);
  });
  it("needs exactly one of --command and --webhook, and known events", async () => {
    expect(await baton(["hook", "add", "--on", "run.done"])).toBe(2);
    expect(await baton(["hook", "add", "--on", "run.nope", "--command", "x"])).not.toBe(0);
    expect(await h.client.call("hooks.list")).toEqual([]);
  });
});

describe("events", () => {
  it("lists the latest events, from an id on", async () => {
    await baton(["group", "create", "team"]);
    await baton(["profile", "create", "acct-a", "--group", "team"]);
    expect(await baton(["events", "--json"])).toBe(0);
    const all = json<{ id: number; type: string }[]>();
    expect(all.map((e) => e.type)).toContain("profile.created");
    expect(await baton(["events", "--after", String(all.at(-2)?.id), "--json"])).toBe(0);
    expect(json<unknown[]>()).toHaveLength(1);
    expect(await baton(["events", "--after", "soon"])).toBe(2);
  });
  it("keeps printing new events with --follow until stopped", async () => {
    await baton(["group", "create", "team"]);
    const stop = new AbortController();
    const following = baton(["events", "--follow"], stop.signal);
    await expect.poll(() => out.join("\n")).toMatch(/group\.created/);
    await h.client.call("profiles.create", { body: { name: "acct-a", group: "team" } });
    await expect.poll(() => out.join("\n"), { timeout: 5_000 }).toMatch(/profile\.created\s+acct-a/);
    stop.abort();
    expect(await following).toBe(0);
  });
});

describe("runs", () => {
  it("queues a run for later, changes its priority and stops it", async () => {
    const file = join(h.dir, "upload-listing.ts");
    await writeFile(file, "// read through the fake run processes\n");
    h.runProcesses.infos.set(file, sampleInfo("upload-listing"));
    await baton(["group", "create", "team"]);
    await baton(["profile", "create", "acct-a", "--group", "team"]);
    expect(await baton(["automation", "add", file])).toBe(0);
    expect(await baton(["automation", "show", "upload-listing"])).toBe(0);
    expect(printed()).toMatch(/open/);

    const at = "2026-11-23T09:30:00.000Z";
    expect(await baton(["run", "upload-listing", "--profile", "acct-a", "--input", '{"titles":["a"]}', "--at", at, "--json"])).toBe(0);
    const { id } = json<{ id: string }>();
    expect(await h.client.call("runs.get", { params: { id } })).toMatchObject({ status: "queued", notBefore: at });

    expect(await baton(["runs", "priority", id, "7"])).toBe(0);
    expect((await h.client.call("runs.get", { params: { id } })).priority).toBe(7);
    expect(await baton(["runs", "priority", id, "500"])).not.toBe(0);
    expect(await baton(["runs", "list", "--status", "queued"])).toBe(0);
    expect(printed()).toContain(id);
    expect(await baton(["runs", "stop", id])).toBe(0);
    expect((await h.client.call("runs.get", { params: { id } })).status).toBe("stopped");
  });
});

describe("takeovers", () => {
  /** A run waiting at `submit` with its tab kept (the run process played by the test). */
  async function waiting(): Promise<string> {
    const file = join(h.dir, "upload-listing.ts");
    await writeFile(file, "// read through the fake run processes\n");
    h.runProcesses.infos.set(file, sampleInfo("upload-listing"));
    await h.client.call("groups.create", { body: { name: "team" } });
    await h.client.call("profiles.create", { body: { name: "acct-a", group: "team" } });
    await h.client.call("automations.add", { body: { path: file } });
    const { id } = await h.client.call("runs.start", { body: { automation: "upload-listing", profile: "acct-a", input: {} } });
    const p = h.runProcesses.runs[0];
    p?.emit({ type: "tab", targetId: "T1" });
    p?.emit({ type: "started", step: "submit", itemIndex: 0, itemsTotal: null });
    p?.emit({ type: "end", ending: { status: "needs_takeover", reason: "no Submit button", error: null, state: {} } });
    p?.exit(0);
    await expect.poll(async () => (await h.client.call("runs.get", { params: { id } })).status).toBe("needs_takeover");
    return id;
  }
  /** Runs a page command, playing the kept page-tool process: what the CLI sent, and its exit code. */
  async function page(argv: string[], env: Record<string, string>, result: object = {}) {
    const existingTool = h.runProcesses.runs[1];
    const beforeSent = existingTool ? existingTool.sent.filter((m) => m.type === "tool").length : 0;
    const running = baton(["page", ...argv], undefined, env);
    await expect
      .poll(() => {
        const tool = h.runProcesses.runs[1];
        return tool ? tool.sent.filter((m) => m.type === "tool").length : 0;
      })
      .toBe(beforeSent + 1);
    const tool = h.runProcesses.runs[1];
    const sent = tool?.sent.filter((m) => m.type === "tool").at(-1);
    if (sent?.type !== "tool") throw new Error("expected a tool message");
    tool?.emit({
      type: "tool_done",
      id: sent.id,
      result: { url: "https://app.example.com/listings/new", title: "New listing", text: null, file: null, ...result },
    });
    const code = await running;
    return { code, command: sent.command };
  }

  it("claims, works the page through every page command, and hands the run back", async () => {
    const id = await waiting();
    expect(await baton(["takeover", "claim", id, "--as", "my-agent"])).toBe(0);
    const env = { BATON_CLAIM: out[0] ?? "" };
    expect(err.join("\n")).toMatch(/You control .* as my-agent/);

    expect(await page(["snapshot", id], env, { text: '- button "Save"' })).toMatchObject({ code: 0, command: { kind: "snapshot" } });
    expect(printed()).toBe('- button "Save"');
    expect(await page(["screenshot", id, "--full"], env, { file: "takeover-1.png" })).toMatchObject({
      command: { kind: "screenshot", fullPage: true },
    });
    expect(printed()).toBe(join(h.paths.runDir(id), "takeover-1.png"));
    expect((await page(["click", id, "--role", "button", "--name", "Save", "--exact"], env)).command).toEqual({
      kind: "click",
      target: { role: "button", name: "Save", exact: true },
    });
    expect((await page(["fill", id, "Brass lamp", "--label", "Title"], env)).command).toEqual({
      kind: "fill",
      target: { label: "Title" },
      value: "Brass lamp",
    });
    expect((await page(["select", id, "Blue", "--selector", "#color", "--nth", "1"], env)).command).toEqual({
      kind: "select",
      target: { selector: "#color", nth: 1 },
      option: "Blue",
    });
    expect((await page(["press", id, "Enter"], env)).command).toEqual({ kind: "press", key: "Enter" });
    expect((await page(["press", id, "Tab", "--text", "Price"], env)).command).toEqual({
      kind: "press",
      key: "Tab",
      target: { text: "Price" },
    });
    expect((await page(["goto", id, "https://app.example.com/listings"], env)).command).toEqual({
      kind: "goto",
      url: "https://app.example.com/listings",
    });
    expect((await page(["upload", id, "photo.png", "--label", "Photo"], env)).command).toEqual({
      kind: "upload",
      target: { label: "Photo" },
      files: [join(process.cwd(), "photo.png")],
    });
    expect(await page(["eval", id, "return 1 + 1;"], env, { value: 2 })).toMatchObject({
      command: { kind: "eval", code: "return 1 + 1;" },
    });
    expect(printed()).toBe("2");
    expect((await page(["click", id, "--ref", "ab12-1-e3"], env)).command).toEqual({
      kind: "click",
      target: { ref: "ab12-1-e3" },
    });
    expect((await page(["press", id, "Enter", "--ref", "ab12-1-e4"], env)).command).toEqual({
      kind: "press",
      key: "Enter",
      target: { ref: "ab12-1-e4" },
    });
    expect((await page(["action", id, "discard-draft"], env)).command).toEqual({ kind: "action", name: "discard-draft" });

    // Batch from @file (passes -> exit 0, resolves relative upload paths against CLI cwd, failing half-way -> exit 1).
    const batchFile = join(h.dir, "batch.json");
    await writeFile(
      batchFile,
      JSON.stringify([{ kind: "snapshot" }, { kind: "upload", target: { ref: "ab12-1-e3" }, files: ["photo.png"] }]),
    );
    const tool = h.runProcesses.runs[1];
    if (!tool) throw new Error("expected kept tool process");
    {
      const before = tool.sent.filter((m) => m.type === "tool").length;
      const running = baton(["page", "batch", id, `@${batchFile}`], undefined, env);
      await expect.poll(() => tool.sent.filter((m) => m.type === "tool").length).toBe(before + 1);
      const c1 = tool.sent.filter((m) => m.type === "tool")[before];
      if (c1?.type !== "tool") throw new Error("expected tool msg");
      tool.emit({ type: "tool_done", id: c1.id, result: { url: "https://app.example.com", title: "T", text: "snap-ok", file: null } });
      await expect.poll(() => tool.sent.filter((m) => m.type === "tool").length).toBe(before + 2);
      const c2 = tool.sent.filter((m) => m.type === "tool")[before + 1];
      if (c2?.type !== "tool") throw new Error("expected tool msg");
      expect(c2.command).toEqual({
        kind: "upload",
        target: { ref: "ab12-1-e3" },
        files: [join(process.cwd(), "photo.png")],
      });
      tool.emit({ type: "tool_done", id: c2.id, result: { url: "https://app.example.com", title: "T", text: null, file: null } });
      expect(await running).toBe(0);
      expect(printed()).toBe("snap-ok");
    }
    {
      const before = tool.sent.filter((m) => m.type === "tool").length;
      const running = baton(["page", "batch", id, `@${batchFile}`], undefined, env);
      await expect.poll(() => tool.sent.filter((m) => m.type === "tool").length).toBe(before + 1);
      const c1 = tool.sent.filter((m) => m.type === "tool")[before];
      if (c1?.type !== "tool") throw new Error("expected tool msg");
      tool.emit({ type: "tool_done", id: c1.id, result: { url: "https://app.example.com", title: "T", text: "snap-1", file: null } });
      await expect.poll(() => tool.sent.filter((m) => m.type === "tool").length).toBe(before + 2);
      const c2 = tool.sent.filter((m) => m.type === "tool")[before + 1];
      if (c2?.type !== "tool") throw new Error("expected tool msg");
      tool.emit({ type: "tool_failed", id: c2.id, error: "stale ref" });
      expect(await running).toBe(1);
      expect(printed()).toContain("failed at #1 (1 done): stale ref");
    }

    // Wrong usage is caught before anything is sent.
    expect(await baton(["page", "click", id], undefined, env)).toBe(2);
    expect(await baton(["page", "click", id, "--label", "A", "--text", "B"], undefined, env)).toBe(2);
    expect(await baton(["page", "click", id, "--ref", "ab12-1-e3", "--nth", "0"], undefined, env)).toBe(2);
    expect(await baton(["page", "batch", id, "[]"], undefined, env)).toBe(2);

    expect(await baton(["takeover", "release", id], undefined, env)).toBe(0);
    expect((await h.client.call("runs.get", { params: { id } })).controller).toBeNull();
    expect(await baton(["takeover", "claim", id, "--as", "my-agent", "--json"])).toBe(0);
    const claim = json<{ claimId: string }>().claimId;
    expect(await baton(["resume", id, "--from", "open", "--item", "0", "--claim", claim])).toBe(0);
    expect(await h.client.call("runs.get", { params: { id } })).toMatchObject({ status: "running", step: "open" });
  });

  it("parks a waiting run with a reason, and refuses a bad item number", async () => {
    const id = await waiting();
    expect(await baton(["takeover", "claim", id, "--as", "my-agent"])).toBe(0);
    const env = { BATON_CLAIM: out[0] ?? "" };
    expect(await baton(["resume", id, "--item", "first"], undefined, env)).toBe(2);
    expect(await baton(["takeover", "claim", id, "--as", "someone-else"])).toBe(1);
    expect(err.join("\n")).toMatch(/controlled by my-agent/);
    expect(await baton(["park", id, "--reason", "needs a new password"], undefined, env)).toBe(0);
    expect(await h.client.call("runs.get", { params: { id } })).toMatchObject({ status: "parked", reason: "needs a new password" });
  });
});
