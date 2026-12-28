/** Pictures through the server: what a run process is told to cover, and which files an agent token gets. */
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { Page } from "playwright-core";
import { afterEach, describe, expect, it } from "vitest";
import { LOCAL_ENV } from "../http/web-auth.ts";
import { type ApiHarness, apiHarness, sampleInfo } from "../testing/api-harness.ts";
import { savePicture } from "./runner/capture.ts";

let h: ApiHarness | undefined;
afterEach(() => h?.cleanup());

async function setup() {
  h = await apiHarness();
  const harness = h;
  await h.client.call("groups.create", { body: { name: "team", settings: { redactSelectors: [".from-group"] } } });
  await h.client.call("profiles.create", { body: { name: "acct-a", group: "team", settings: { redactSelectors: [".own"] } } });
  await h.client.call("profiles.create", { body: { name: "acct-b", group: "team" } });
  await h.client.call("secrets.set", { body: { name: "login-pw", profile: "acct-a", value: "blue-kettle-42" } });
  const autoPath = join(h.dir, "auto.ts");
  await writeFile(autoPath, "");
  h.runProcesses.infos.set(autoPath, sampleInfo("upload-listing"));
  await h.client.call("automations.add", { body: { path: autoPath } });
  const { token } = await h.client.call("tokens.create", { body: { name: "bot", scope: "agent" } });

  async function waitingRun(profile: string) {
    const started = await harness.client.call("runs.start", { body: { automation: "upload-listing", profile, input: {} } });
    const proc = harness.runProcesses.runs.at(-1);
    if (!proc) throw new Error("run process missing");
    proc.emit({ type: "tab", targetId: `tab-${started.id}` });
    proc.emit({ type: "end", ending: { status: "needs_takeover", reason: "paused", error: null, state: null } });
    await expect.poll(async () => (await harness.client.call("runs.get", { params: { id: started.id } })).status).toBe("needs_takeover");
    return { id: started.id, start: proc.sent.find((m) => m.type === "start") };
  }

  const request = (path: string, init: { body?: unknown; claim?: string } = {}) =>
    harness.app.request(
      path,
      {
        method: init.body === undefined ? "GET" : "POST",
        headers: {
          authorization: `Bearer ${token}`,
          "content-type": "application/json",
          ...(init.claim ? { "x-baton-claim": init.claim } : {}),
        },
        ...(init.body === undefined ? {} : { body: JSON.stringify(init.body) }),
      },
      LOCAL_ENV,
    );
  return { h: harness, waitingRun, request };
}

describe("pictures", () => {
  it("saves no file when covering fails, and says why", async () => {
    const page = { mainFrame: () => null, frames: () => [], screenshot: () => Promise.reject(new Error("gone")) } as unknown as Page;
    const saved: string[] = [];
    const warned: string[] = [];
    const save = async (name: string) => void saved.push(name);
    expect(await savePicture(page, "end.png", { selectors: [], values: [] }, save, (m) => warned.push(m))).toBe(false);
    expect(saved).toEqual([]);
    expect(warned).toEqual(["no picture end.png: taking the picture failed or took too long"]);
  });

  it("tells a run and an agent's picture what to cover, and gives the agent only its own file", async () => {
    const { h, waitingRun, request } = await setup();
    const run = await waitingRun("acct-a");
    expect(run.start).toMatchObject({ cover: { selectors: [".from-group", ".own"], values: [] } });
    const other = await waitingRun("acct-b");
    const claim = (await h.client.call("runs.claim", { params: { id: run.id }, body: { as: "bot" } })).claimId;

    const asked = request(`/api/runs/${run.id}/page`, { body: { claim, command: { kind: "screenshot" } } });
    const tool = () => h.runProcesses.runs.at(-1)?.sent.find((m) => m.type === "tool");
    await expect.poll(tool).toBeTruthy();
    const sent = tool();
    const proc = h.runProcesses.runs.at(-1);
    if (sent?.type !== "tool" || !proc) throw new Error("no page command");
    // All the profile's values, though this run was given none of them.
    expect(sent.cover).toEqual({ selectors: [".from-group", ".own"], values: ["blue-kettle-42"] });
    expect(sent.fileName).toMatch(/^agent-\d+\.png$/);
    const covered = { password: 1, values: 0, selectors: 0, frames: 0 };
    proc.emit({ type: "file", name: sent.fileName, data: new Uint8Array([1, 2, 3]) });
    proc.emit({
      type: "tool_done",
      id: sent.id,
      result: { url: "https://app.example.com/", title: "Form", text: null, file: sent.fileName, covered },
    });
    const answer = await asked;
    expect(answer.status).toBe(200);
    expect(await answer.json()).toMatchObject({ covered, file: { name: sent.fileName } });

    for (const id of [run.id, other.id]) {
      for (const name of ["failed-run.png", "end.png", "takeover-1.png", "log.jsonl", "agent-1.png"]) {
        await writeFile(join(h.paths.runDir(id), name), "x").catch(() => {});
      }
    }
    const file = (id: string, name: string, c?: string) => request(`/api/runs/${id}/files/${name}`, c ? { claim: c } : {});
    expect((await file(run.id, sent.fileName, claim)).status).toBe(200);
    expect((await request(`/api/runs/${run.id}/files/${sent.fileName}?claim=${claim}`)).status).toBe(200);
    for (const name of ["failed-run.png", "end.png", "takeover-1.png", "log.jsonl"]) {
      expect((await file(run.id, name, claim)).status, name).toBe(403);
    }
    expect((await file(run.id, sent.fileName)).status, "no claim").toBe(403);
    expect((await file(run.id, sent.fileName, "cl_wrong")).status, "wrong claim").not.toBe(200);
    expect((await file(other.id, "agent-1.png", claim)).status, "another run").not.toBe(200);
    await h.client.call("runs.release", { params: { id: run.id }, body: { claim } });
    expect((await file(run.id, sent.fileName, claim)).status, "released").not.toBe(200);
  });
});
