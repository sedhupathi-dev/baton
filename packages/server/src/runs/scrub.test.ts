import { mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { createClient } from "@baton/shared";
import { afterEach, describe, expect, it } from "vitest";
import { hookRunner } from "../hooks/runner.ts";
import { type ApiHarness, apiHarness, sampleInfo } from "../testing/api-harness.ts";
import { runFolder } from "./files.ts";
import { FromRunner } from "./protocol.ts";
import { NOT_SCRUBBED, SCRUBBED } from "./scrub.ts";

const SECRET = 'made up "pw" 7Q&x';
const OTHER = "second-made-up-value";
const basic = Buffer.from(`acct-a:${SECRET}`).toString("base64");
const forms = [SECRET, encodeURIComponent(SECRET), JSON.stringify(SECRET).slice(1, -1), basic];
const all = forms.join(" | ");
/** What must not be found anywhere: the forms, and the part of the header that holds the value. */
const needles = [...forms.slice(0, 3), basic.slice(10, -4)];
const at = "2026-11-22T10:00:00.000Z";

function expectClean(text: string, where: string) {
  for (const n of needles) expect(text, where).not.toContain(n);
}

let h: ApiHarness | undefined;
afterEach(() => h?.cleanup());

async function setup(options: { secretKey?: string } = {}) {
  h = await apiHarness(options);
  const api = h;
  await api.client.call("groups.create", { body: { name: "team" } });
  await api.client.call("profiles.create", { body: { name: "acct-a", group: "team" } });
  const path = join(api.dir, "auto.ts");
  await writeFile(path, "");
  api.runProcesses.infos.set(path, sampleInfo("upload-listing"));
  await api.client.call("automations.add", { body: { path } });
  const { token } = await api.client.call("tokens.create", { body: { name: "bot", scope: "agent" } });
  const agent = createClient({ url: "http://baton", token, fetch: api.fetch });
  return { api, agent };
}

async function startRun(api: ApiHarness) {
  const run = await api.client.call("runs.start", { body: { automation: "upload-listing", profile: "acct-a", input: {} } });
  const proc = api.runProcesses.runs.at(-1);
  if (!proc) throw new Error("run process missing");
  const get = () => api.client.call("runs.get", { params: { id: run.id } });
  const messages = async () => (await api.client.call("runs.log", { params: { id: run.id } })).lines.map((l) => l.message);
  return { id: run.id, proc, get, messages };
}

async function folderText(api: ApiHarness, id: string): Promise<string> {
  const dir = api.paths.runDir(id);
  const texts = await Promise.all((await readdir(dir)).map(async (name) => `${name}\n${await readFile(join(dir, name), "utf8")}`));
  return texts.join("\n");
}

async function useSecret(proc: { emit: (m: FromRunner) => void; sent: unknown[] }, name: string) {
  proc.emit({ type: "secret_get", id: `get-${name}`, name });
  await expect.poll(() => proc.sent).toContainEqual(expect.objectContaining({ type: "secret_value", id: `get-${name}`, ok: true }));
}

describe("stored secrets in what a run leaves behind", () => {
  it("has every message a run process can send either cleaned or listed as an exception", () => {
    const kinds = FromRunner.options.map((o) => o.shape.type.value);
    expect([...SCRUBBED, ...NOT_SCRUBBED].sort()).toEqual([...kinds].sort());
  });

  it("cleans every field before anything is stored or sent on, and leaves the script's state whole", async () => {
    const { api } = await setup();
    await api.client.call("secrets.set", { body: { name: "pw", profile: "acct-a", value: SECRET } });
    const posted: string[] = [];
    await api.repos.hooks.add({
      id: "h1",
      spec: { on: ["run.step", "run.needs_takeover", "run.done", "run.parked"], webhook: "http://192.168.0.5:8080/baton" },
      createdAt: at,
    });
    const hooks = hookRunner({
      repos: api.repos,
      events: api.events,
      home: api.dir,
      runDir: api.paths.runDir,
      fetch: async (_url, init) => {
        posted.push(String(init?.body));
        return new Response("ok");
      },
      onError: () => {},
    });
    const run = await startRun(api);
    const state = { token: SECRET, header: basic };
    const position = { step: "open", itemIndex: 0, restarts: 0 };

    run.proc.emit({ type: "tab", targetId: "tab1" });
    run.proc.emit({ type: "started", step: `open ${all}`, itemIndex: 0, itemsTotal: null });
    run.proc.emit({ type: "status", text: all });
    await expect.poll(async () => (await run.get()).waitingFor).toContain("[secret]");
    expectClean((await run.get()).waitingFor ?? "", "status");
    run.proc.emit({ type: "log", line: { at, level: "info", step: all, item: 0, message: all } });
    run.proc.emit({ type: "console", entry: { at, kind: "console", text: all, url: `https://app.example.com/?p=${all}` } });
    run.proc.emit({ type: "file", name: "failure.json", data: Buffer.from(JSON.stringify({ text: all, raw: SECRET })) });
    run.proc.emit({ type: "file", name: "aria.txt", data: Buffer.from(all) });
    run.proc.emit({ type: "checkpoint", position, state });
    run.proc.emit({
      type: "end",
      ending: { status: "needs_takeover", reason: all, error: { message: all, step: all, url: all, stack: all }, state },
    });
    await expect.poll(async () => (await run.get()).status).toBe("needs_takeover");

    expect((await run.get()).state).toEqual({ token: "[secret]", header: expect.stringContaining("[secret]") });
    const { claimId } = await api.client.call("runs.claim", { params: { id: run.id }, body: { as: "bot" } });
    await api.client.call("runs.resume", { params: { id: run.id }, body: { claim: claimId } });
    const next = api.runProcesses.runs.at(-1);
    if (!next || next === run.proc) throw new Error("no new process");
    expect(next.sent[0]).toMatchObject({ type: "start", state });

    next.emit({ type: "end", ending: { status: "needs_takeover", reason: "look", error: null, state } });
    await expect.poll(async () => (await run.get()).status).toBe("needs_takeover");
    const second = await api.client.call("runs.claim", { params: { id: run.id }, body: { as: "bot" } });
    await api.client.call("runs.park", { params: { id: run.id }, body: { claim: second.claimId, reason: all } });
    await api.client.call("runs.resume", { params: { id: run.id }, body: {} });
    await expect.poll(async () => (await run.get()).status).toBe("running");
    api.runProcesses.runs.at(-1)?.emit({ type: "end", ending: { status: "done", result: { [SECRET]: all }, state } });
    await expect.poll(async () => (await run.get()).status).toBe("done");
    await expect.poll(() => posted.some((p) => p.includes('"run.done"'))).toBe(true);

    expectClean(await folderText(api, run.id), "run folder");
    const { state: stored, ...row } = (await api.repos.runs.get(run.id)) ?? {};
    expect(stored).toEqual(state);
    expectClean(JSON.stringify(row), "run row");
    expectClean(JSON.stringify(await api.repos.events.list({ limit: 500 })), "events");
    expectClean(posted.join("\n"), "hooks");
    await hooks.stop();
  });

  it("stores no quote from a page that was cut off, and an agent gets none at all", async () => {
    const { api, agent } = await setup();
    await api.client.call("secrets.set", { body: { name: "pw", profile: "acct-a", value: OTHER } });
    const run = await startRun(api);
    const quote = '      - <div title="second-made-u…">second-made…</div> intercepts pointer events';
    const message = `page.click: Timeout 1500ms exceeded.\nCall log:\n${quote}`;
    run.proc.output("stderr", `    '${quote}',`);
    run.proc.emit({ type: "status", text: message });
    run.proc.emit({ type: "log", line: { at, level: "info", step: null, item: null, message } });
    run.proc.emit({ type: "file", name: "failure.json", data: Buffer.from(JSON.stringify({ error: { message, stack: message } })) });
    const error = { message, step: "open", url: null, stack: message };
    run.proc.emit({ type: "end", ending: { status: "needs_takeover", reason: message, error, state: {} } });
    await expect.poll(async () => (await run.get()).status).toBe("needs_takeover");

    const stored = [
      await folderText(api, run.id),
      JSON.stringify(await api.repos.runs.get(run.id)),
      JSON.stringify(await api.repos.events.list({ limit: 500 })),
    ].join("\n");
    expect(stored).not.toContain("second-");
    expect(stored).toContain("<…> intercepts pointer events");
    expect(JSON.parse(await readFile(join(api.paths.runDir(run.id), "failure.json"), "utf8")).error.message).toContain("\n      - <…>");
    const log = JSON.stringify(await agent.call("runs.log", { params: { id: run.id } }));
    expect(log).toContain("[a quote from the page is left out]");
  });

  it("cleans a process's output lines", async () => {
    const { api } = await setup();
    await api.client.call("secrets.set", { body: { name: "pw", profile: "acct-a", value: SECRET } });
    const run = await startRun(api);
    run.proc.output("stderr", `printed ${SECRET}`);
    await expect.poll(run.messages).toContain("printed [secret]");
  });

  it("still masks a value that's changed and then deleted in the middle of the run", async () => {
    const { api } = await setup();
    await api.client.call("secrets.set", { body: { name: "pw", profile: "acct-a", value: SECRET } });
    const run = await startRun(api);
    await useSecret(run.proc, "pw");

    await api.client.call("secrets.set", { body: { name: "pw", profile: "acct-a", value: OTHER } });
    run.proc.emit({ type: "log", line: { at, level: "info", step: null, item: null, message: `old ${SECRET} new ${OTHER}` } });
    await expect.poll(run.messages).toContain("old [secret] new [secret]");
    await api.client.call("secrets.delete", { params: { name: "pw" }, query: { profile: "acct-a" } });
    run.proc.emit({ type: "log", line: { at, level: "info", step: null, item: null, message: `still ${SECRET}` } });
    await expect.poll(run.messages).toContain("still [secret]");
  });

  it("goes on with a wrong key, and refuses agent tokens with the reason", async () => {
    const { api, agent } = await setup({ secretKey: Buffer.alloc(32, 7).toString("base64") });
    const run = await startRun(api);
    // A row encrypted with some other key.
    await api.repos.secrets.insert({
      id: "s1",
      name: "pw",
      scope: "global",
      scopeId: "",
      nonce: "AAAA",
      ciphertext: "AAAA",
      tag: "AAAA",
      keyId: "another-key",
      sites: [],
      createdAt: at,
      updatedAt: at,
      lastUsedAt: null,
    });
    run.proc.emit({ type: "log", line: { at, level: "info", step: null, item: null, message: "working" } });
    run.proc.emit({ type: "end", ending: { status: "done", result: null, state: null } });
    await expect.poll(async () => (await run.get()).status).toBe("done");
    expect(await run.messages()).toContain("working");

    for (const call of [
      () => agent.call("runs.get", { params: { id: run.id } }),
      () => agent.call("runs.log", { params: { id: run.id } }),
      () => agent.call("runs.get", { params: { id: "r_missing" } }),
    ]) {
      await expect(call()).rejects.toMatchObject({ code: "internal", message: expect.stringMatching(/key/i) });
    }
  });

  it("cleans a run stored before for agent tokens only", async () => {
    const { api, agent } = await setup();
    const run = await startRun(api);
    run.proc.emit({ type: "end", ending: { status: "done", result: null, state: null } });
    await expect.poll(async () => (await run.get()).status).toBe("done");
    // Stored as an older version did, before the secret was known to mask anything.
    const quote = `locator.click: Timeout 5ms exceeded.\nCall log:\n  - locator resolved to <input value="${SECRET.slice(0, 9)}…"/>`;
    const record = await api.repos.runs.get(run.id);
    if (!record) throw new Error("no record");
    await api.repos.runs.put({ ...record, reason: `${all}\n${quote}`, result: { [SECRET]: all } });
    const folder = runFolder(api.paths.runDir(run.id));
    await mkdir(folder.dir, { recursive: true });
    await folder.appendLog({ at, level: "error", step: null, item: null, message: all });
    await folder.appendLog({ at, level: "error", step: null, item: null, message: quote });
    await folder.appendLog({ at, level: "info", step: null, item: null, message: "two\nordinary lines" });
    await api.client.call("secrets.set", { body: { name: "pw", group: "team", value: SECRET } });

    const answers = [
      await agent.call("runs.get", { params: { id: run.id } }),
      await agent.call("runs.list", {}),
      await agent.call("runs.log", { params: { id: run.id } }),
    ];
    for (const answer of answers) {
      const text = JSON.stringify(answer);
      expectClean(text, "agent answer");
      expect(text).toContain("[secret]");
      expect(text).not.toContain("locator resolved to");
    }
    expect(JSON.stringify(answers[2])).toContain("two\\nordinary lines");
    await expect(agent.call("runs.get", { params: { id: SECRET } })).rejects.toMatchObject({
      message: "no run [secret]",
    });

    expect((await run.get()).reason).toContain(SECRET);
    expect(await run.messages()).toContain(all);
  });
});
