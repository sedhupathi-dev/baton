import { mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createClient } from "@baton/shared";
import { afterEach, describe, expect, it } from "vitest";
import { z } from "zod";
import { type ApiHarness, apiHarness, sampleInfo } from "../testing/api-harness.ts";

const PASSWORD = "made-up-password-7Q";
const CODE = 48291377;
const input = { title: "Desk lamp", password: PASSWORD, code: CODE };
const inputSchema = z
  .object({
    title: z.string(),
    password: z.string().meta({ sensitive: true }),
    code: z.number().meta({ sensitive: true }),
  })
  .toJSONSchema();

const open: ApiHarness[] = [];
const homes: string[] = [];
afterEach(async () => {
  for (const h of open.splice(0)) await h.close().catch(() => {});
  for (const home of homes.splice(0)) await rm(home, { recursive: true, force: true });
});

async function server(home: string, secretKey?: string) {
  const api = await apiHarness({ home, onError: () => {}, ...(secretKey ? { secretKey } : {}) });
  open.push(api);
  return api;
}

async function addAutomation(api: ApiHarness, name: string, schema: unknown = inputSchema) {
  const path = join(api.dir, `${name}.ts`);
  await writeFile(path, "");
  api.runProcesses.infos.set(path, { ...sampleInfo(name), inputSchema: schema });
  await api.client.call("automations.add", { body: { path } });
}

async function setup() {
  const home = await mkdtemp(join(tmpdir(), "baton-sealed-"));
  homes.push(home);
  const api = await server(home);
  await api.client.call("groups.create", { body: { name: "team" } });
  await api.client.call("profiles.create", { body: { name: "acct-a", group: "team" } });
  await addAutomation(api, "upload-listing");
  const { token } = await api.client.call("tokens.create", { body: { name: "bot", scope: "agent" } });
  return { home, api, agent: createClient({ url: "http://baton", token, fetch: api.fetch }) };
}

const body = (extra: Record<string, unknown> = {}) => ({ automation: "upload-listing", profile: "acct-a", ...extra });
const start = (api: ApiHarness, extra: Record<string, unknown> = { input }) => api.client.call("runs.start", { body: body(extra) });
const get = (api: ApiHarness, id: string) => api.client.call("runs.get", { params: { id } });
const last = (api: ApiHarness) => {
  const proc = api.runProcesses.runs.at(-1);
  if (!proc) throw new Error("run process missing");
  return proc;
};

/** Every byte under the server's folder: the database with its journal, run folders and the rest. */
async function expectNowhere(home: string) {
  const names = await readdir(home, { recursive: true, withFileTypes: true });
  let read = 0;
  for (const entry of names.filter((e) => e.isFile())) {
    const path = join(entry.parentPath, entry.name);
    const bytes = await readFile(path);
    for (const value of [PASSWORD, String(CODE)]) expect(bytes.includes(value), `${value} in ${path}`).toBe(false);
    read++;
  }
  expect(read).toBeGreaterThan(1);
}

describe("sensitive inputs of a run", () => {
  it("are never stored or shown as they are, and reach the run process", async () => {
    const { home, api, agent } = await setup();
    const run = await start(api);
    const proc = last(api);
    await expect.poll(() => proc.sent).toContainEqual(expect.objectContaining({ type: "start", input }));
    const hidden = { title: "Desk lamp", password: "[sensitive]", code: "[sensitive]" };
    expect(run.input).toEqual(hidden);
    expect((await get(api, run.id)).input).toEqual(hidden);
    expect((await agent.call("runs.get", { params: { id: run.id } })).input).toBeNull();
    await expectNowhere(home);

    const at = "2026-11-22T10:00:00.000Z";
    proc.emit({ type: "log", line: { at, level: "info", step: null, item: null, message: `typing ${PASSWORD} and ${CODE}` } });
    proc.output("stdout", `printed ${PASSWORD}`);
    proc.emit({ type: "file", name: "aria.txt", data: Buffer.from(`value ${PASSWORD}`) });
    proc.emit({ type: "end", ending: { status: "done", result: { used: PASSWORD, code: CODE }, state: {} } });
    await expect.poll(async () => (await get(api, run.id)).status).toBe("done");
    expect((await get(api, run.id)).result).toEqual({ used: "[secret]", code: "[secret]" });
    const log = await api.client.call("runs.log", { params: { id: run.id } });
    expect(log.lines.map((l) => l.message)).toContain("typing [secret] and [secret]");
    await expectNowhere(home);
  });

  it("are masked in error texts too, with no stored secret, also where a quote of one was cut off", async () => {
    const { api } = await setup();
    const run = await start(api);
    const cut = `<input value="${PASSWORD.slice(0, 12)}…"/> intercepts pointer events`;
    const reason = `${cut}\nused ${PASSWORD}`;
    last(api).emit({ type: "end", ending: { status: "failed", reason, error: { message: reason, step: null, url: null, stack: reason } } });
    await expect.poll(async () => (await get(api, run.id)).status).toBe("failed");
    const row = JSON.stringify(await api.repos.runs.get(run.id));
    expect(row).not.toContain(PASSWORD.slice(0, 12));
    expect(row).toContain("used [secret]");
  });

  it("aren't kept in memory for a run that has ended", async () => {
    const { api } = await setup();
    const run = await start(api);
    last(api).emit({ type: "end", ending: { status: "done", result: null, state: { seen: PASSWORD } } });
    await expect.poll(async () => (await get(api, run.id)).status).toBe("done");
    expect((await get(api, run.id)).state).toEqual({ seen: "[secret]" });
    // With another key in place, only values still held could be masked by name.
    await writeFile(api.paths.secretKey, `${Buffer.alloc(32, 9).toString("base64")}\n`);
    expect((await get(api, run.id)).state).toEqual({ "[sensitive] 0": "[sensitive]" });
  });

  it("are known to the masker and the run process after a restart", async () => {
    const { home, api } = await setup();
    await api.client.call("profiles.create", { body: { name: "acct-b", group: "team" } });
    const running = await start(api);
    const waiting = await start(api, { input, profile: "acct-b" });
    await expect.poll(() => api.runProcesses.runs.length).toBe(2);
    last(api).emit({ type: "checkpoint", position: { step: "open", itemIndex: 0, restarts: 0 }, state: { seen: PASSWORD } });
    last(api).emit({ type: "end", ending: { status: "needs_takeover", reason: "look", error: null, state: {} } });
    await expect.poll(async () => (await get(api, waiting.id)).status).toBe("needs_takeover");
    await api.close();

    const after = await server(home);
    await after.runs.recover();
    // The one that waits has no process: its state is still masked.
    for (const id of [running.id, waiting.id]) {
      const detail = await get(after, id);
      expect(detail.input).toMatchObject({ password: "[sensitive]" });
      if (id === waiting.id) expect(detail).toMatchObject({ status: "needs_takeover", state: { seen: "[secret]" } });
    }
    await expect.poll(() => after.runProcesses.runs.length).toBeGreaterThan(0);
    expect(last(after).sent[0]).toMatchObject({ type: "start", input });
  });

  it("fail a run that can't open them, naming the key, and hide what can't be checked", async () => {
    const { home, api } = await setup();
    const first = await start(api);
    last(api).emit({ type: "checkpoint", position: { step: "open", itemIndex: 0, restarts: 0 }, state: { seen: PASSWORD } });
    last(api).emit({ type: "end", ending: { status: "needs_takeover", reason: "look", error: null, state: {} } });
    await expect.poll(async () => (await get(api, first.id)).status).toBe("needs_takeover");
    await api.close();

    const after = await server(home, Buffer.alloc(32, 9).toString("base64"));
    const detail = await get(after, first.id);
    expect(detail.state).toEqual({ "[sensitive] 0": "[sensitive]" });
    const { claimId } = await after.client.call("runs.claim", { params: { id: first.id }, body: { as: "bot" } });
    await after.client.call("runs.resume", { params: { id: first.id }, body: { claim: claimId } });
    await expect.poll(async () => (await get(after, first.id)).status).toBe("failed");
    expect((await get(after, first.id)).reason).toMatch(/sensitive input.*another secret key/);
    expect(after.runProcesses.runs).toHaveLength(0);
    await expect(start(after, { inputFrom: first.id })).rejects.toThrow(/another secret key/);
  });

  it("aren't stored when the key can't be read", async () => {
    const { home, api } = await setup();
    await api.close();
    const after = await server(home, "not-a-key");
    await expect(start(after)).rejects.toThrow(/BATON_SECRET_KEY/);
    expect((await after.client.call("runs.list", { query: {} })).total).toBe(0);
  });

  it("are used again with inputFrom, for the same automation and not by agents", async () => {
    const { home, api, agent } = await setup();
    await addAutomation(api, "other-task");
    const first = await start(api);
    // The automation has dropped its marks meanwhile: what was sealed stays sealed.
    await writeFile(join(api.dir, "upload-listing.ts"), "");
    api.runProcesses.infos.set(join(api.dir, "upload-listing.ts"), { ...sampleInfo("upload-listing"), inputSchema: {} });
    await api.client.call("automations.reload", { params: { name: "upload-listing" } });
    const again = await start(api, { inputFrom: first.id });
    expect(again.id).not.toBe(first.id);
    expect(again.input).toMatchObject({ password: "[sensitive]", code: "[sensitive]" });
    last(api).emit({ type: "end", ending: { status: "done", result: null, state: {} } });
    const stored = await api.repos.runs.get(again.id);
    expect(stored?.input).not.toEqual((await api.repos.runs.get(first.id))?.input);
    await expectNowhere(home);

    await expect(start(api, { inputFrom: first.id, automation: "other-task" })).rejects.toThrow(/is of upload-listing/);
    await expect(start(api, { inputFrom: first.id, input })).rejects.toThrow(/not both/);
    await expect(start(api, { inputFrom: "nope" })).rejects.toThrow(/no run nope/);
    await expect(agent.call("runs.start", { body: body({ inputFrom: first.id }) })).rejects.toThrow(/inputFrom/);
  });

  it("compares a requestKey with the opened input", async () => {
    const { home, api } = await setup();
    const first = await start(api, { input, requestKey: "k1" });
    expect((await start(api, { input, requestKey: "k1" })).id).toBe(first.id);
    await expect(start(api, { input: { ...input, password: "made-up-other" }, requestKey: "k1" })).rejects.toThrow(/already used/);
    await expectNowhere(home);
  });

  it("are opened for page commands, and masked in their answers", async () => {
    const { api, agent } = await setup();
    const run = await start(api);
    last(api).emit({ type: "tab", targetId: "tab1" });
    last(api).emit({ type: "end", ending: { status: "needs_takeover", reason: "look", error: null, state: {} } });
    await expect.poll(async () => (await get(api, run.id)).status).toBe("needs_takeover");
    const { claimId } = await agent.call("runs.claim", { params: { id: run.id }, body: { as: "bot" } });
    const answer = agent.call("runs.page", { params: { id: run.id }, body: { claim: claimId, command: { kind: "snapshot" } } });
    await expect.poll(() => api.runProcesses.runs.length).toBe(2);
    const tool = last(api);
    await expect.poll(() => tool.sent).toContainEqual(expect.objectContaining({ type: "tool", noReadBack: true }));
    expect(tool.sent[0]).toMatchObject({ type: "tool_open", input });
    const sent = tool.sent.find((m) => m.type === "tool");
    if (sent?.type !== "tool") throw new Error("no command");
    tool.emit({
      type: "tool_done",
      id: sent.id,
      result: { url: "https://app.example.com/", title: "", file: null, text: `value: ${PASSWORD} ${CODE}` },
    });
    expect((await answer).text).toBe("value: [secret] [secret]");
  });

  it("refuses an input with baton's own key in it", async () => {
    const { api } = await setup();
    await expect(start(api, { input: { ...input, extra: { $baton: "sealed" } } })).rejects.toThrow(/\$baton/);
  });
});
