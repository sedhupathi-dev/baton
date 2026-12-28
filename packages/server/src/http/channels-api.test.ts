import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { type ApiHarness, apiHarness, sampleInfo, testLicenceKeys } from "../testing/api-harness.ts";

const SLACK = "https://hooks.slack.com/services/T000/B000/abcdefghijklmnopqrstuvwx";
const keys = testLicenceKeys();
let h: ApiHarness;

beforeEach(async () => {
  h = await apiHarness({ licenceKeys: keys.publicKeys, onError: () => {} });
  await h.client.call("licence.set", { body: { key: keys.licence() } });
  await h.client.call("groups.create", { body: { name: "team" } });
  await h.client.call("profiles.create", { body: { name: "acct-a", group: "team" } });
});
afterEach(async () => {
  await h.cleanup();
});

/** A run that waits for a takeover, with this reason. */
async function waitingRun(reason: string): Promise<string> {
  const before = h.runProcesses.runs.length;
  const started = await h.client.call("runs.manual", { body: { profile: "acct-a" } });
  await expect.poll(() => h.runProcesses.runs.length).toBe(before + 1);
  h.runProcesses.runs[before]?.emit({ type: "tab", targetId: `tab-${before}` });
  h.runProcesses.runs[before]?.emit({ type: "end", ending: { status: "needs_takeover", reason, error: null, state: null } });
  await expect.poll(async () => (await h.client.call("runs.get", { params: { id: started.id } })).status).toBe("needs_takeover");
  return started.id;
}

/** The same, for a run of an automation: a manual run sends nothing. */
async function waitingAutomation(reason: string): Promise<string> {
  await h.repos.automations.put({
    name: "upload-listing",
    path: `${h.dir}/upload-listing.ts`,
    addedAt: "x",
    loadedAt: "x",
    info: sampleInfo("upload-listing"),
    error: null,
  });
  const before = h.runProcesses.runs.length;
  const started = await h.client.call("runs.start", { body: { automation: "upload-listing", profile: "acct-a", input: {} } });
  await expect.poll(() => h.runProcesses.runs.length).toBe(before + 1);
  h.runProcesses.runs[before]?.emit({ type: "tab", targetId: `tab-${before}` });
  h.runProcesses.runs[before]?.emit({ type: "end", ending: { status: "needs_takeover", reason, error: null, state: null } });
  await expect.poll(async () => (await h.client.call("runs.get", { params: { id: started.id } })).status).toBe("needs_takeover");
  return started.id;
}

const add = (more: object = {}) => h.client.call("channels.add", { body: { name: "alerts", kind: "slack", webhook: SLACK, ...more } });

describe("messages over the API", () => {
  it("tells a channel about a run that needs a takeover, but not about a manual one", async () => {
    await add();
    await waitingRun("paused");
    const id = await waitingAutomation("a one-time code is asked for");
    await expect.poll(() => h.sent.length).toBe(1);
    expect(h.sent[0]?.message).toEqual({
      title: "upload-listing needs a takeover",
      profile: "acct-a",
      reason: "a one-time code is asked for",
      link: { label: "Open the run", url: `https://baton.example.com/runs/${id}` },
    });
  });

  it("puts a working takeover link in, with an entry in the audit log and nowhere else", async () => {
    await add({ takeoverLink: true });
    const id = await waitingAutomation("otp");
    await expect.poll(() => h.sent.length).toBe(1);
    const url = h.sent[0]?.message.link?.url ?? "";
    expect(url).toMatch(/^https:\/\/baton\.example\.com\/link#[\w-]{43}$/);
    const secret = url.split("#")[1] ?? "";
    const links = await h.client.call("links.list");
    expect(links).toMatchObject([{ runId: id, createdBy: "channel alerts", state: "open" }]);
    const audit = (await h.client.call("audit.list", { query: {} })).entries;
    expect(audit.find((e) => e.action === "link.create")).toMatchObject({ via: "system", user: null });
    const tables = await Promise.all(
      (["messages", "channels", "links", "events", "audit"] as const).map((t) => h.db.selectFrom(t).selectAll().execute()),
    );
    expect(JSON.stringify(tables)).not.toContain(secret);
  });

  it("answers no role but an admin's, and no agent token", async () => {
    await add();
    const made = await h.client.call("tokens.create", { body: { name: "helper", scope: "agent" } });
    const agent = h.as(made.token);
    await expect(agent.call("channels.list")).rejects.toMatchObject({ code: "forbidden" });
    await expect(agent.call("channels.test", { params: { name: "alerts" } })).rejects.toMatchObject({ code: "forbidden" });
    for (const role of ["developer"] as const) {
      await h.client.call("users.create", { body: { name: role, role, password: "a made up password" } });
      const { token } = await h.anon.call("tokens.create", { body: { name: role, user: role, password: "a made up password" } });
      await expect(h.as(token).call("channels.list")).rejects.toMatchObject({ code: "forbidden" });
      await expect(h.as(token).call("channels.remove", { params: { name: "alerts" } })).rejects.toMatchObject({ code: "forbidden" });
    }
    expect(h.sent).toEqual([]);
  });

  it("never gives an address or password back, also not in an error", async () => {
    const answers: unknown[] = [
      await add(),
      await h.client.call("channels.list"),
      await h.client.call("channels.test", { params: { name: "alerts" } }),
      await h.client.call("secrets.list", { query: {} }),
      await h.client.call("events.list", { query: {} }),
      (await h.client.call("audit.list", { query: {} })).entries,
    ];
    for (const bad of [`${SLACK}#x`, SLACK.replace("slack.com", "example.com"), "https://a.webhook.office.com/abcdefghijklmnopqrstuvwx"]) {
      answers.push(
        await h.client.call("channels.change", { params: { name: "alerts" }, body: { webhook: bad } }).catch((e: Error) => e.message),
      );
    }
    expect(JSON.stringify(answers)).not.toContain("abcdefghijklmnopqrstuvwx");
  });

  it("sends nothing after the licence is removed", async () => {
    await add();
    await h.client.call("licence.delete");
    await waitingAutomation("otp");
    await expect(h.client.call("channels.test", { params: { name: "alerts" } })).rejects.toMatchObject({ code: "forbidden" });
    await new Promise((r) => setTimeout(r, 100));
    expect(h.sent).toEqual([]);
  });
});
