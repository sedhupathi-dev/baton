import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { ApiError, createClient } from "@baton/shared";
import { afterEach, describe, expect, it } from "vitest";
import { LOCAL_ENV } from "../http/web-auth.ts";
import { SECRET_MASK } from "../secrets/mask.ts";
import { type ApiHarness, apiHarness, sampleInfo } from "../testing/api-harness.ts";

let h: ApiHarness | undefined;
afterEach(() => h?.cleanup());

async function setupWaitingRun() {
  h = await apiHarness();
  await h.client.call("groups.create", { body: { name: "team" } });
  await h.client.call("profiles.create", { body: { name: "acct-a", group: "team" } });
  const autoPath = join(h.dir, "auto.ts");
  await writeFile(autoPath, "");
  h.runProcesses.infos.set(autoPath, sampleInfo("upload-listing"));
  await h.client.call("automations.add", { body: { path: autoPath } });

  const started = await h.client.call("runs.start", { body: { automation: "upload-listing", profile: "acct-a", input: {} } });
  const proc = h.runProcesses.runs.at(-1);
  if (!proc) throw new Error("run process missing");
  proc.emit({ type: "tab", targetId: "tab1" });
  proc.emit({ type: "end", ending: { status: "needs_takeover", reason: "sign-in", error: null, state: null } });
  await expect.poll(async () => (await h?.client.call("runs.get", { params: { id: started.id } }))?.status).toBe("needs_takeover");
  const { claimId } = await h.client.call("runs.claim", { params: { id: started.id }, body: { as: "bot" } });
  return { h, runId: started.id, claimId };
}

describe("fillSecret server flow and result masking", () => {
  it("warns when setting a secret shorter than 4 characters and refuses fillSecret for it", async () => {
    const { h, runId, claimId } = await setupWaitingRun();
    const res = await h.client.call("secrets.set", {
      body: { name: "pin", profile: "acct-a", value: "123", sites: ["https://app.example.com"] },
    });
    expect(res.warnings.some((w) => /4 characters/i.test(w))).toBe(true);

    const before = h.runProcesses.runs.length;
    await expect(
      h.client.call("runs.page", {
        params: { id: runId },
        body: { claim: claimId, command: { kind: "fillSecret", target: { label: "Password" }, secret: "pin" } },
      }),
    ).rejects.toMatchObject({ code: "invalid" });
    expect(h.runProcesses.runs.length).toBe(before);
  });

  it("refuses fillSecret when a secret has no sites or does not exist, without starting a tool process", async () => {
    const { h, runId, claimId } = await setupWaitingRun();
    await h.client.call("secrets.set", {
      body: { name: "api-key", profile: "acct-a", value: "long-secret-value" },
    });
    const before = h.runProcesses.runs.length;
    await expect(
      h.client.call("runs.page", {
        params: { id: runId },
        body: { claim: claimId, command: { kind: "fillSecret", target: { label: "Password" }, secret: "api-key" } },
      }),
    ).rejects.toMatchObject({ code: "forbidden", message: expect.stringMatching(/only scripts can use it/i) });

    await expect(
      h.client.call("runs.page", {
        params: { id: runId },
        body: { claim: claimId, command: { kind: "fillSecret", target: { label: "Password" }, secret: "missing" } },
      }),
    ).rejects.toMatchObject({ code: "not_found" });

    expect(h.runProcesses.runs.length).toBe(before);
  });

  it("sends secretPayload only on the fillSecret command and emits secret.used without the value", async () => {
    const { h, runId, claimId } = await setupWaitingRun();
    await h.client.call("secrets.set", {
      body: { name: "login-pw", profile: "acct-a", value: "super-secret-pw!", sites: ["https://app.example.com"] },
    });

    const pending = h.client.call("runs.page", {
      params: { id: runId },
      body: {
        claim: claimId,
        command: {
          kind: "batch",
          commands: [
            { kind: "fill", target: { label: "Username" }, value: "demo" },
            { kind: "fillSecret", target: { label: "Password" }, secret: "login-pw" },
          ],
        },
      },
    });

    await expect.poll(() => h.runProcesses.runs.at(-1)?.sent.filter((m) => m.type === "tool").length).toBe(1);
    const toolProc = h.runProcesses.runs.at(-1);
    if (!toolProc) throw new Error("expected tool process");
    const firstTool = toolProc.sent.find((m) => m.type === "tool");
    if (!firstTool || firstTool.type !== "tool") throw new Error("expected tool");
    expect(firstTool.secretPayload).toBeUndefined();
    toolProc.emit({
      type: "tool_done",
      id: firstTool.id,
      result: { url: "https://app.example.com/login", title: "Login", text: null, file: null },
    });

    await expect.poll(() => toolProc.sent.filter((m) => m.type === "tool").length).toBe(2);
    const secondTool = toolProc.sent.filter((m) => m.type === "tool")[1];
    if (!secondTool || secondTool.type !== "tool") throw new Error("expected tool");
    expect(secondTool.secretPayload).toEqual({ value: "super-secret-pw!", sites: ["https://app.example.com"] });
    toolProc.emit({
      type: "tool_done",
      id: secondTool.id,
      result: { url: "https://app.example.com/login", title: "Login", text: null, file: null },
    });

    const out = await pending;
    expect(out.batch).toEqual({ done: 2, failed: null });

    const events = await h.client.call("events.list", { query: {} });
    const used = events.find((e) => e.type === "secret.used");
    expect(used).toBeDefined();
    expect(used?.subject).toBe("login-pw");
    expect(used?.data).toEqual({ scope: "profile", profile: "acct-a", run: runId, by: "bot" });
    expect(JSON.stringify(used)).not.toContain("super-secret-pw!");
  });

  it("masks all profile/group/global secrets (including overridden ones) in results and Playwright fill errors", async () => {
    const { h, runId, claimId } = await setupWaitingRun();
    // Global secret overridden by profile secret: BOTH values must be masked.
    await h.client.call("secrets.set", {
      body: { name: "login-pw", value: "global-old-pw", sites: ["https://app.example.com"] },
    });
    await h.client.call("secrets.set", {
      body: { name: "login-pw", profile: "acct-a", value: "prof&new pw!", sites: ["https://app.example.com"] },
    });

    // 1. PageResult fields: url, title, text, value
    const pendingRes = h.client.call("runs.page", {
      params: { id: runId },
      body: { claim: claimId, command: { kind: "eval", code: "1" } },
    });
    await expect.poll(() => h.runProcesses.runs.at(-1)?.sent.filter((m) => m.type === "tool").length).toBe(1);
    const toolProc = h.runProcesses.runs.at(-1);
    if (!toolProc) throw new Error("expected tool process");
    const cmd1 = toolProc.sent.find((m) => m.type === "tool");
    if (!cmd1 || cmd1.type !== "tool") throw new Error("expected tool");
    toolProc.emit({
      type: "tool_done",
      id: cmd1.id,
      result: {
        url: `https://app.example.com/?a=${encodeURIComponent("prof&new pw!")}&b=global-old-pw`,
        title: "Title prof&amp;new pw!",
        text: "Body prof&new pw! and global-old-pw",
        value: { leaked: "prof&new pw!", old: "global-old-pw" },
        file: null,
      },
    });
    const maskedRes = await pendingRes;
    expect(maskedRes.url).toBe(`https://app.example.com/?a=${SECRET_MASK}&b=${SECRET_MASK}`);
    expect(maskedRes.title).toBe(`Title ${SECRET_MASK}`);
    expect(maskedRes.text).toBe(`Body ${SECRET_MASK} and ${SECRET_MASK}`);
    expect(maskedRes.value).toEqual({ leaked: SECRET_MASK, old: SECRET_MASK });

    // 2. Playwright fill error quoting the secret in its call log
    const pendingErr = h.client.call("runs.page", {
      params: { id: runId },
      body: { claim: claimId, command: { kind: "fillSecret", target: { label: "Password" }, secret: "login-pw" } },
    });
    await expect.poll(() => toolProc.sent.filter((m) => m.type === "tool").length).toBe(2);
    const cmd2 = toolProc.sent.filter((m) => m.type === "tool")[1];
    if (!cmd2 || cmd2.type !== "tool") throw new Error("expected tool");
    toolProc.emit({
      type: "tool_failed",
      id: cmd2.id,
      error: 'elementHandle.fill("prof&new pw!"): Target closed\nCall log:\n  - elementHandle.fill("prof&new pw!")',
    });
    const caught = await pendingErr.catch((e: unknown) => e);
    expect(caught).toBeInstanceOf(ApiError);
    expect((caught as ApiError).message).not.toContain("prof&new pw!");
    expect((caught as ApiError).message).toContain(SECRET_MASK);
  });

  it("limits an agent token's page commands when the profile has a stored secret, and nobody else's", async () => {
    const { h, runId, claimId } = await setupWaitingRun();
    const { token } = await h.client.call("tokens.create", { body: { name: "bot", scope: "agent" } });
    const agent = createClient({ url: "http://baton", token, fetch: h.fetch });
    let sent = 0;
    const limited = async (client: typeof h.client) => {
      const pending = client.call("runs.page", { params: { id: runId }, body: { claim: claimId, command: { kind: "snapshot" } } });
      const tools = () => h.runProcesses.runs.at(-1)?.sent.filter((m) => m.type === "tool") ?? [];
      sent++;
      await expect.poll(() => tools().length).toBe(sent);
      const tool = tools()[sent - 1];
      if (tool?.type !== "tool") throw new Error("expected tool");
      const result = { url: "https://app.example.com", title: "Home", text: "", file: null };
      h.runProcesses.runs.at(-1)?.emit({ type: "tool_done", id: tool.id, result });
      await pending;
      return tool.noReadBack === true;
    };

    expect(await limited(agent)).toBe(false);
    await h.client.call("secrets.set", { body: { name: "api-token", value: "used-by-scripts-only", sites: [] } });
    expect(await limited(agent)).toBe(true);
    expect(await limited(h.client)).toBe(false);
  });

  it("lists only fillable secrets (non-empty sites) for a run via GET /api/runs/:id/secrets, including for agent tokens", async () => {
    const { h, runId } = await setupWaitingRun();
    await h.client.call("secrets.set", {
      body: { name: "global-pw", value: "global-val", sites: ["https://app.example.com"] },
    });
    await h.client.call("secrets.set", {
      body: { name: "script-only", profile: "acct-a", value: "script-secret-val" },
    });
    await h.client.call("secrets.set", {
      body: { name: "login-pw", profile: "acct-a", value: "acct-a-secret-val", sites: ["https://login.example.com"] },
    });

    const agentTok = await h.client.call("tokens.create", { body: { name: "bot-secrets", scope: "agent" } });
    const res = await h.app.request(`/api/runs/${runId}/secrets`, { headers: { authorization: `Bearer ${agentTok.token}` } }, LOCAL_ENV);
    expect(res.status).toBe(200);
    const list = (await res.json()) as Array<{ name: string; sites: string[] }>;
    expect(list).toEqual([
      { name: "global-pw", sites: ["https://app.example.com"] },
      { name: "login-pw", sites: ["https://login.example.com"] },
    ]);
    expect(JSON.stringify(list)).not.toContain("global-val");
    expect(JSON.stringify(list)).not.toContain("acct-a-secret-val");
  });

  it("answers secret_get IPC for running steps and takeover actions (including secrets without sites and missing names)", async () => {
    h = await apiHarness();
    await h.client.call("groups.create", { body: { name: "team" } });
    await h.client.call("profiles.create", { body: { name: "acct-a", group: "team" } });
    const autoPath = join(h.dir, "auto.ts");
    await writeFile(autoPath, "");
    h.runProcesses.infos.set(autoPath, sampleInfo("upload-listing"));
    await h.client.call("automations.add", { body: { path: autoPath } });
    await h.client.call("secrets.set", {
      body: { name: "api-token", profile: "acct-a", value: "tok-no-sites" },
    });

    const started = await h.client.call("runs.start", { body: { automation: "upload-listing", profile: "acct-a", input: {} } });
    const runProc = h.runProcesses.runs.at(-1);
    if (!runProc) throw new Error("expected run process");
    runProc.emit({ type: "tab", targetId: "tab1" });
    runProc.emit({ type: "secret_get", id: "s1", name: "api-token" });
    runProc.emit({ type: "secret_get", id: "s2", name: "does-not-exist" });

    await expect.poll(() => runProc.sent.filter((m) => m.type === "secret_value").length).toBe(2);
    const replies = runProc.sent.filter((m) => m.type === "secret_value");
    expect(replies[0]).toEqual({ type: "secret_value", id: "s1", ok: true, value: "tok-no-sites" });
    expect(replies[1]).toMatchObject({ type: "secret_value", id: "s2", ok: false, error: expect.stringContaining("does-not-exist") });

    // Also works for takeover actions in the page-tool process
    runProc.emit({ type: "end", ending: { status: "needs_takeover", reason: "paused", error: null, state: null } });
    await expect.poll(async () => (await h?.client.call("runs.get", { params: { id: started.id } }))?.status).toBe("needs_takeover");
    const { claimId } = await h.client.call("runs.claim", { params: { id: started.id }, body: { as: "operator" } });

    const actPending = h.client.call("runs.page", {
      params: { id: started.id },
      body: { claim: claimId, command: { kind: "action", name: "discard-draft" } },
    });
    const harness = h;
    await expect.poll(() => harness.runProcesses.runs.at(-1)?.sent.filter((m) => m.type === "tool").length).toBe(1);
    const toolProc = harness.runProcesses.runs.at(-1);
    if (!toolProc) throw new Error("expected tool process");
    const toolCmd = toolProc.sent.find((m) => m.type === "tool");
    if (!toolCmd || toolCmd.type !== "tool") throw new Error("expected tool");
    toolProc.emit({ type: "secret_get", id: "a1", name: "api-token" });
    await expect.poll(() => toolProc.sent.filter((m) => m.type === "secret_value").length).toBe(1);
    expect(toolProc.sent.find((m) => m.type === "secret_value")).toEqual({
      type: "secret_value",
      id: "a1",
      ok: true,
      value: "tok-no-sites",
    });
    toolProc.emit({ type: "tool_done", id: toolCmd.id, result: { url: "https://app.example.com", title: "Home", text: null, file: null } });
    await actPending;

    const events = await h.client.call("events.list", { query: {} });
    const used = events.filter((e) => e.type === "secret.used");
    expect(used.map((e) => e.data)).toEqual([
      { scope: "profile", profile: "acct-a", run: started.id, by: "script" },
      { scope: "profile", profile: "acct-a", run: started.id, by: "operator" },
    ]);
  });
});
