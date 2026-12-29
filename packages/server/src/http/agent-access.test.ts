/** What agent tokens may do with a profile (`agentAccess`), as real requests. */
import type { AgentAccess, Client } from "@baton/shared";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { type ApiHarness, apiHarness, sampleInfo } from "../testing/api-harness.ts";

let h: ApiHarness;
let bearer: string;
let agent: Client;

beforeEach(async () => {
  h = await apiHarness();
  await h.client.call("groups.create", { body: { name: "team" } });
  for (const name of ["acct-a", "acct-b"]) await h.client.call("profiles.create", { body: { name, group: "team" } });
  h.runProcesses.infos.set("/auto.ts", sampleInfo("upload-listing"));
  await h.repos.automations.put({
    name: "upload-listing",
    path: "/auto.ts",
    info: sampleInfo("upload-listing"),
    error: null,
    addedAt: "2026-11-22T10:00:00.000Z",
    loadedAt: "2026-11-22T10:00:00.000Z",
  });
  bearer = (await h.client.call("tokens.create", { body: { name: "bot", scope: "agent" } })).token;
  agent = h.as(bearer);
});
afterEach(() => h.cleanup());

const allow = (agentAccess: AgentAccess, name = "acct-a") =>
  h.client.call("profiles.patch", { params: { name }, body: { set: { agentAccess } } });
const forbidden = (message: RegExp) => ({ code: "forbidden", message: expect.stringMatching(message) });
const statusOf = async (id: string) => (await h.client.call("runs.get", { params: { id } })).status;

/** A run whose script is working. */
async function running(kind: "automation" | "manual" = "automation", profile = "acct-a") {
  const before = h.runProcesses.runs.length;
  const run =
    kind === "manual"
      ? await h.client.call("runs.manual", { body: { profile } })
      : await h.client.call("runs.start", { body: { automation: "upload-listing", profile } });
  await expect.poll(() => h.runProcesses.runs.length, { timeout: 30_000 }).toBeGreaterThan(before);
  return { id: run.id, process: h.runProcesses.runs.at(-1) };
}
/** The same, stopped on a screen it doesn't know. */
async function waiting(kind: "automation" | "manual" = "automation", profile = "acct-a"): Promise<string> {
  const { id, process } = await running(kind, profile);
  process?.emit({ type: "tab", targetId: `tab-${id}` });
  process?.emit({ type: "end", ending: { status: "needs_takeover", reason: "a login page", error: null, state: null } });
  await expect.poll(() => statusOf(id), { timeout: 30_000 }).toBe("needs_takeover");
  return id;
}

describe("agentAccess", { timeout: 120_000 }, () => {
  it("full (the default): agents start runs, open the browser and stop runs", async () => {
    const run = await agent.call("runs.start", { body: { automation: "upload-listing", profile: "acct-a" } });
    await agent.call("runs.stop", { params: { id: run.id } });
    expect((await agent.call("runs.manual", { body: { profile: "acct-b" } })).profile).toBe("acct-b");
  });

  it("fix: agents take over a waiting run and hand it back, but start, stop and open nothing", async () => {
    const id = await waiting();
    await allow("fix");
    expect((await agent.call("runs.get", { params: { id } })).id).toBe(id);
    const { claimId } = await agent.call("runs.claim", { params: { id }, body: { as: "bot" } });
    await agent.call("runs.touch", { params: { id }, body: { claim: claimId } });

    const only = forbidden(/only take over runs that wait for help in profile acct-a/);
    await expect(agent.call("runs.stop", { params: { id } })).rejects.toMatchObject(only);
    await expect(agent.call("runs.start", { body: { automation: "upload-listing", profile: "acct-a" } })).rejects.toMatchObject(only);
    await expect(agent.call("runs.manual", { body: { profile: "acct-a" } })).rejects.toMatchObject(only);

    const before = h.runProcesses.runs.length;
    await agent.call("runs.resume", { params: { id }, body: { claim: claimId } });
    await expect.poll(() => h.runProcesses.runs.length, { timeout: 30_000 }).toBeGreaterThan(before);
  });

  it("fix: agents don't take a run from its working script, nor a browser a person opened by hand", async () => {
    await allow("fix");
    const { id } = await running();
    await expect(agent.call("runs.claim", { params: { id }, body: { as: "bot", when: "now" } })).rejects.toMatchObject({
      code: "conflict",
    });
    expect((await h.repos.runs.get(id))?.controlRequest).toBeNull();

    await allow("fix", "acct-b");
    const manual = await waiting("manual", "acct-b");
    await expect(agent.call("runs.claim", { params: { id: manual }, body: { as: "bot" } })).rejects.toMatchObject(
      forbidden(/not use its browser freely/),
    );
  });

  it("none: agents see neither the profile nor its runs, and can't act on them", async () => {
    const id = await waiting();
    const other = await waiting("automation", "acct-b");
    await allow("none");
    expect((await agent.call("profiles.list", {})).map((p) => p.name)).toEqual(["acct-b"]);
    const page = await agent.call("runs.list", { query: {} });
    expect([page.runs.map((r) => r.id), page.total]).toEqual([[other], 1]);
    expect((await agent.call("runs.list", { query: { profile: "acct-a" } })).total).toBe(0);

    const no = forbidden(/may not use profile acct-a/);
    const params = { id };
    await expect(agent.call("runs.get", { params })).rejects.toMatchObject(no);
    await expect(agent.call("runs.log", { params, query: {} })).rejects.toMatchObject(no);
    await expect(agent.call("runs.secrets", { params })).rejects.toMatchObject(no);
    await expect(agent.call("runs.claim", { params, body: { as: "bot" } })).rejects.toMatchObject(no);
    await expect(agent.call("runs.park", { params, body: {} })).rejects.toMatchObject(no);
    await expect(agent.call("runs.resume", { params, body: {} })).rejects.toMatchObject(no);
    await expect(agent.call("runs.start", { body: { automation: "upload-listing", profile: "acct-a" } })).rejects.toMatchObject(no);
    expect(await statusOf(id)).toBe("needs_takeover");
  });

  it("applies at once to a run an agent holds: only giving it back is left", async () => {
    const id = await waiting();
    const { claimId } = await agent.call("runs.claim", { params: { id }, body: { as: "bot" } });
    await allow("none");
    const no = forbidden(/may not use profile acct-a/);
    const command = { kind: "snapshot" } as const;
    await expect(agent.call("runs.page", { params: { id }, body: { claim: claimId, command } })).rejects.toMatchObject(no);
    await expect(agent.call("runs.touch", { params: { id }, body: { claim: claimId } })).rejects.toMatchObject(no);
    const file = await h.fetch(`http://baton/api/runs/${id}/files/agent-1.png`, {
      headers: { authorization: `Bearer ${bearer}`, "x-baton-claim": claimId },
    });
    expect(file.status).toBe(403);
    expect(((await file.json()) as { message: string }).message).toMatch(/may not use profile acct-a/);
    await agent.call("runs.release", { params: { id }, body: { claim: claimId } });
    expect((await h.client.call("runs.get", { params: { id } })).controller).toBeNull();
  });

  it("fix: agents keep, park and resume a stuck run, but don't end a script's break early", async () => {
    const id = await waiting();
    await allow("fix");
    const { claimId } = await agent.call("runs.claim", { params: { id }, body: { as: "bot" } });
    expect((await agent.call("runs.park", { params: { id }, body: { claim: claimId } })).status).toBe("parked");
    expect((await agent.call("runs.resume", { params: { id }, body: {} })).status).not.toBe("parked");

    const resting = await waiting("automation", "acct-b");
    await allow("fix", "acct-b");
    const record = await h.repos.runs.get(resting);
    if (!record) throw new Error("no run");
    await h.repos.runs.put({ ...record, status: "resting", notBefore: "2026-11-23T10:00:00.000Z" });
    await expect(agent.call("runs.resume", { params: { id: resting }, body: {} })).rejects.toMatchObject(forbidden(/on a break/));
    expect(await statusOf(resting)).toBe("resting");
    await allow("full", "acct-b");
    expect((await agent.call("runs.resume", { params: { id: resting }, body: {} })).status).not.toBe("resting");
  });

  it("looks again inside the run's lock: access taken away meanwhile counts", async () => {
    const { id } = await running();
    const claim = h.runs.claim(id, "bot", "cli", "now", undefined, { check: async () => ({ waitingOnly: true }) });
    await expect(claim).rejects.toMatchObject({ code: "conflict" });
    expect((await h.repos.runs.get(id))?.controlRequest).toBeNull();
  });

  it("comes from the profile, else its group, else the global setting; people aren't limited by it", async () => {
    await h.client.call("settings.patch", { body: { set: { agentAccess: "none" } } });
    expect(await agent.call("profiles.list", {})).toEqual([]);
    await h.client.call("groups.patch", { params: { name: "team" }, body: { set: { agentAccess: "fix", about: "Accounts of the team" } } });
    await allow("full", "acct-b");
    const seen = (await agent.call("profiles.list", {})).map((p) => [p.name, p.agentAccess, p.about]);
    expect(seen).toEqual([
      ["acct-a", "fix", "Accounts of the team"],
      ["acct-b", "full", "Accounts of the team"],
    ]);
    await allow("none");
    expect((await h.client.call("runs.manual", { body: { profile: "acct-a" } })).profile).toBe("acct-a");
  });

  it("closes the runs of a deleted profile to agents, and still says when a profile is unknown", async () => {
    const id = await waiting();
    await h.client.call("runs.stop", { params: { id } });
    await h.client.call("browser.close", { params: { name: "acct-a" }, query: { force: true } });
    await h.client.call("profiles.delete", { params: { name: "acct-a" } });
    await expect(agent.call("runs.get", { params: { id } })).rejects.toMatchObject(forbidden(/no longer exists/));
    // A new profile by the same name doesn't open the old one's runs.
    await h.client.call("profiles.create", { body: { name: "acct-a", group: "team" } });
    await expect(agent.call("runs.get", { params: { id } })).rejects.toMatchObject(forbidden(/no longer exists/));
    expect((await agent.call("runs.list", { query: {} })).total).toBe(0);
    await expect(agent.call("runs.manual", { body: { profile: "nobody" } })).rejects.toMatchObject({ code: "not_found" });
  });
});
