import { afterEach, describe, expect, it, vi } from "vitest";
import { type ApiHarness, apiHarness } from "../testing/api-harness.ts";

let h: ApiHarness;
afterEach(() => h?.cleanup());

const PROXY = "http://proxy.example.com:8080";
const PASSWORD = "Heron-proxy-9043";
const byName = { params: { name: "acct-a" } };

async function setUp({ licensed = true, onError }: { licensed?: boolean; onError?: (context: string) => void } = {}) {
  h = await apiHarness({ secretKey: Buffer.alloc(32, 7).toString("base64"), ...(onError ? { onError } : {}) });
  if (licensed) await h.licensed();
  await h.client.call("groups.create", { body: { name: "team" } });
  await h.client.call("profiles.create", { body: { name: "acct-a", group: "team" } });
}
const secret = (value = `acct-a:${PASSWORD}`) => h.client.call("secrets.set", { body: { name: "proxy-login", value, sites: [] } });
const set = (values: Record<string, unknown>) => h.client.call("profiles.patch", { ...byName, body: { set: values } });
const open = () => h.client.call("browser.open", { ...byName, body: {} });
const close = () => h.client.call("browser.close", { ...byName, query: {} });
const launchArgs = () => h.os.launches.at(-1)?.extraArgs ?? [];
const launched = () => h.os.launches.length;
async function acctA() {
  const profile = await h.repos.profiles.byName("acct-a");
  if (!profile) throw new Error("no acct-a");
  return profile;
}
const running = () => [...h.os.procs.values()].filter((p) => p.alive).length;

describe("a profile's proxy over the API", () => {
  it("needs a licence to be set or changed, and is used and can be taken away without one", async () => {
    await setUp({ licensed: false });
    await expect(set({ proxy: PROXY })).rejects.toThrow(/needs a team licence/);
    await expect(h.client.call("groups.patch", { params: { name: "team" }, body: { set: { proxy: PROXY } } })).rejects.toThrow(/licence/);
    await expect(h.client.call("groups.create", { body: { name: "other", settings: { proxy: PROXY } } })).rejects.toThrow(/licence/);
    await expect(h.client.call("profiles.create", { body: { name: "acct-b", group: "team", settings: { proxy: PROXY } } })).rejects.toThrow(
      /licence/,
    );

    await h.licensed();
    await set({ proxy: PROXY, proxyBypass: ["app.example.com"] });
    await h.licence.remove();
    await expect(set({ proxyBypass: [] })).rejects.toThrow(/licence/);
    await expect(set({ proxy: "http://other.example.com:1" })).rejects.toThrow(/licence/);
    await set({ idleCloseMin: 5 });
    await open();
    expect(launchArgs()).toContain(`--proxy-server=${PROXY}`);
    expect(launchArgs()).toContain("--proxy-bypass-list=app.example.com");
    await close();
    const after = await h.client.call("profiles.patch", { ...byName, body: { unset: ["proxy"] } });
    expect(after.settings).toEqual({ idleCloseMin: 5 });
  });

  it("goes on being used when the licence has ended", async () => {
    await setUp();
    await set({ proxy: PROXY });
    h.advance(3 * 365 * 24 * 60 * 60 * 1000);
    expect(h.licence.has("team")).toBe(false);
    await open();
    expect(launchArgs()).toContain(`--proxy-server=${PROXY}`);
  });

  it("refuses what can't work, with a reason and without repeating a password", async () => {
    await setUp();
    await expect(set({ proxy: "http://u:pw-in-url@proxy.example.com:8080" })).rejects.toThrow(/proxySecret/);
    await expect(set({ proxy: "proxy.example.com" })).rejects.toThrow(/http:\/\//);
    await expect(set({ proxy: PROXY, proxyBypass: ["a.example.com;direct://"] })).rejects.toThrow();
    await expect(set({ proxySecret: "proxy-login" })).rejects.toThrow(/set proxy here too/);
    await expect(set({ proxy: "socks5://proxy.example.com:1080", proxySecret: "proxy-login" })).rejects.toThrow(/SOCKS5/);
    await set({ proxy: PROXY, proxySecret: "proxy-login" });
    await expect(set({ proxy: "socks5://proxy.example.com:1080" })).rejects.toThrow(/SOCKS5/);
    expect(JSON.stringify(await h.client.call("events.list", {}))).not.toContain("pw-in-url");
  });

  it("signs the new browser in, and shows the proxy without the password", async () => {
    await setUp();
    await secret();
    await set({ proxy: PROXY, proxySecret: "proxy-login" });
    const { browser } = await open();
    expect(browser.proxy).toBe(PROXY);
    expect(h.signIns).toEqual([
      {
        port: browser.port,
        login: { address: { scheme: "http", host: "proxy.example.com", port: 8080 }, username: "acct-a", password: PASSWORD },
      },
    ]);
    const answers = [await h.client.call("browsers.list"), await h.client.call("profiles.get", byName)];
    const events = await h.client.call("events.list", {});
    expect(JSON.stringify([answers, events, launchArgs()])).not.toContain(PASSWORD);
  });

  const remove = async () => {
    await secret();
    await h.client.call("secrets.delete", { params: { name: "proxy-login" } });
  };
  const spoil = async () => {
    await secret();
    const [row] = await h.repos.secrets.listAll();
    if (!row) throw new Error("no secret");
    const { nonce, ciphertext, keyId, updatedAt } = row;
    await h.repos.secrets.updateEncrypted(row.id, { nonce, ciphertext, keyId, updatedAt, tag: Buffer.alloc(16).toString("base64") });
  };

  it.each([
    ["is missing", async () => {}, /doesn't exist for this profile/],
    ["was deleted", remove, /doesn't exist for this profile/],
    ["has no name in it", () => secret("only-a-password"), /must be `name:password`/],
    ["can't be read", spoil, /could not open the browser/],
  ])("doesn't open a browser when the secret %s", async (_what, prepare, message) => {
    // With a secret that can't be read, the audit log says it can't mask, and goes on.
    const errors: string[] = [];
    await setUp({ onError: (context) => errors.push(context) });
    await prepare();
    await set({ proxy: PROXY, proxySecret: "proxy-login" });
    await expect(open()).rejects.toThrow(message);
    expect(launched()).toBe(0);
    expect(await h.client.call("browsers.list")).toEqual([]);
    expect(errors.filter((e) => e !== "masking an audit entry")).toEqual([]);
  });

  it("closes the browser again when the proxy can't be signed in to", async () => {
    await setUp();
    await secret();
    await set({ proxy: PROXY, proxySecret: "proxy-login" });
    h.failProxySignIn("the proxy refused the name and password");
    await expect(open()).rejects.toThrow(/refused the name and password/);
    expect([launched(), running()]).toEqual([1, 0]);
    expect(await h.client.call("browsers.list")).toEqual([]);
  });

  it("doesn't open on a stored setting it can't take apart", async () => {
    await setUp();
    const profile = await acctA();
    await h.repos.profiles.update(profile.id, { settings: { proxy: "nonsense" } });
    await expect(open()).rejects.toThrow();
    expect(launched()).toBe(0);
  });

  it("opens an unused browser again when its proxy was set or changed", async () => {
    await setUp();
    await open();
    const [record] = await h.repos.browsers.list();
    if (!record) throw new Error("no browser");
    await h.repos.browsers.put({ ...record, holders: [], idleSince: "2026-11-22T10:00:00.000Z" });
    await set({ proxy: PROXY });
    expect((await open()).browser.proxy).toBe(PROXY);
    expect([launched(), running()]).toEqual([2, 1]);
  });

  it("never hands a browser that goes out directly to anyone new once a proxy is set", async () => {
    await setUp();
    await open();
    await set({ proxy: PROXY });
    await expect(open()).rejects.toThrow(/opened without its proxy; close it/);
    const profile = await acctA();
    await expect(h.browsers.holdForRun(profile.id, "r1")).rejects.toMatchObject({ code: "conflict" });
    await close();
    expect((await open()).browser.proxy).toBe(PROXY);
  });

  it("lets others join a held browser on an older proxy", async () => {
    await setUp();
    await set({ proxy: PROXY });
    await open();
    await set({ proxy: "http://other.example.com:3128" });
    expect((await open()).browser.proxy).toBe(PROXY);
    expect(launched()).toBe(1);
  });

  /** Lets go of every hold, as after the person stopped using the browser. */
  async function letGo() {
    for (const record of await h.repos.browsers.list())
      await h.repos.browsers.put({ ...record, holders: [], idleSince: "2026-11-22T10:00:00.000Z" });
  }

  it("lets nobody join an idle browser that goes out directly, but lets a held one be watched", async () => {
    await setUp();
    await open();
    await set({ proxy: PROXY });
    // Held, by a waiting run for instance: somebody has to be able to solve it.
    await expect(h.browsers.join("acct-a")).resolves.toEqual(expect.any(String));
    await letGo();
    await expect(h.browsers.join("acct-a")).rejects.toThrow(/opened without its proxy; close it/);
    expect((await h.repos.browsers.list())[0]?.holders).toEqual([]);
  });

  const moveTo = async (settings: Record<string, unknown>) => {
    await h.client.call("groups.create", { body: { name: "other", settings } });
    await h.client.call("profiles.patch", { ...byName, body: { group: "other" } });
  };

  it.each([
    ["moved to a group with another proxy", () => moveTo({ proxy: "http://other.example.com:3128" })],
    ["moved to a group without one", () => moveTo({})],
    [
      "given another bypass list",
      () => h.client.call("groups.patch", { params: { name: "team" }, body: { set: { proxyBypass: ["a.example.com"] } } }),
    ],
    [
      "given another password",
      async () => {
        h.advance(1000);
        await secret("acct-a:another-password-58");
      },
    ],
  ])("lets nobody join an idle browser after it was %s, and opens it again", async (_what, change) => {
    await setUp();
    await secret();
    await h.client.call("groups.patch", { params: { name: "team" }, body: { set: { proxy: PROXY, proxySecret: "proxy-login" } } });
    await open();
    await change();
    // Held, it can still be watched.
    await expect(h.browsers.join("acct-a")).resolves.toEqual(expect.any(String));
    await letGo();
    await expect(h.browsers.join("acct-a")).rejects.toThrow(/current proxy and password; close it/);
    expect((await h.repos.browsers.list())[0]?.holders).toEqual([]);
    await open();
    expect([launched(), running()]).toEqual([2, 1]);
  });

  it("lets an idle browser that's current be joined", async () => {
    await signedIn();
    await letGo();
    await expect(h.browsers.join("acct-a")).resolves.toEqual(expect.any(String));
  });

  async function signedIn() {
    await setUp();
    await secret();
    await set({ proxy: PROXY, proxySecret: "proxy-login" });
    await open();
  }
  const changeSecret = async () => {
    h.advance(1000);
    await secret("acct-a:another-password-58");
  };

  it("opens an unused browser again when the proxy's password was changed", async () => {
    await signedIn();
    await letGo();
    await open();
    expect(launched()).toBe(1);
    await changeSecret();
    await letGo();
    await open();
    expect([launched(), running()]).toEqual([2, 1]);
    expect(h.signIns.at(-1)?.login.password).toBe("another-password-58");
  });

  it("leaves a browser in use alone when the proxy's password was changed", async () => {
    await signedIn();
    await changeSecret();
    await open();
    expect(launched()).toBe(1);
  });

  it("opens an unused browser again when another secret of that name applies, or none is named any more", async () => {
    await signedIn();
    h.advance(1000);
    await h.client.call("secrets.set", { body: { name: "proxy-login", value: "acct-a:own-password-31", profile: "acct-a", sites: [] } });
    await letGo();
    await open();
    expect(h.signIns.at(-1)?.login.password).toBe("own-password-31");
    await h.client.call("profiles.patch", { ...byName, body: { unset: ["proxySecret"] } });
    await letGo();
    await open();
    expect([launched(), running()]).toEqual([3, 1]);
  });

  it("records the use of the secret for the sign-in, without its value", async () => {
    await signedIn();
    const used = (await h.client.call("events.list", {})).filter((e) => e.type === "secret.used");
    expect(used.map((e) => [e.subject, e.data])).toEqual([["proxy-login", { scope: "global", profile: "acct-a", proxy: PROXY }]]);
  });

  const audited = async (action: string) =>
    (await h.audit.page({ action }, { limit: 100 })).reverse().map((e) => ({ ...e, data: JSON.parse(e.data) as Record<string, unknown> }));

  it("writes down every change of a proxy, with what was and is, and nothing for a refused one", async () => {
    await setUp();
    const group = { params: { name: "team" } };
    await h.client.call("groups.patch", { ...group, body: { set: { proxy: PROXY, proxySecret: "proxy-login" } } });
    await h.client.call("groups.patch", { ...group, body: { unset: ["proxy"] } });
    await set({ proxy: PROXY, proxyBypass: ["app.example.com"] });
    await set({ proxy: "http://other.example.com:1" });
    await h.client.call("profiles.patch", { ...byName, body: { unset: ["proxy"] } });
    expect((await audited("group.change")).map((e) => [e.target, e.data.changes])).toEqual([
      ["team", { proxy: [null, PROXY], proxySecret: [null, "proxy-login"] }],
      ["team", { proxy: [PROXY, null], proxySecret: ["proxy-login", null] }],
    ]);
    expect((await audited("profile.change")).map((e) => e.data.changes)).toEqual([
      { proxy: [null, PROXY], proxyBypass: [null, ["app.example.com"]] },
      { proxy: [PROXY, "http://other.example.com:1"] },
      { proxy: ["http://other.example.com:1", null], proxyBypass: [["app.example.com"], null] },
    ]);

    await set({ proxy: PROXY, proxySecret: "proxy-login" });
    const before = (await h.audit.page({}, { limit: 1000 })).length;
    await expect(set({ proxy: "http://other.example.com:1" })).rejects.toThrow(/proxySecret/);
    await expect(set({ proxy: "socks5://proxy.example.com:1080" })).rejects.toThrow(/SOCKS5/);
    await h.licence.remove();
    const removed = (await h.audit.page({}, { limit: 1000 })).length - before;
    await expect(set({ proxyBypass: [] })).rejects.toThrow(/licence/);
    await expect(h.client.call("groups.patch", { ...group, body: { set: { proxy: PROXY } } })).rejects.toThrow(/licence/);
    await expect(h.client.call("groups.create", { body: { name: "other", settings: { proxy: PROXY } } })).rejects.toThrow(/licence/);
    const acctB = { name: "acct-b", group: "team", settings: { proxy: PROXY } };
    await expect(h.client.call("profiles.create", { body: acctB })).rejects.toThrow(/licence/);
    expect((await h.audit.page({}, { limit: 1000 })).length).toBe(before + removed);
  });

  it("writes down a proxy a group or profile is created with", async () => {
    await setUp();
    const settings = { proxy: PROXY, proxySecret: "proxy-login" };
    await h.client.call("groups.create", { body: { name: "other", settings } });
    await h.client.call("profiles.create", { body: { name: "acct-b", group: "team", settings } });
    expect((await audited("group.create")).at(-1)?.data).toEqual({ settings });
    expect((await audited("profile.create")).at(-1)?.data).toEqual({ group: "team", settings });
  });

  it("writes down the sign-in as baton's own use of the secret, never its value", async () => {
    await signedIn();
    const uses = await audited("secret.use");
    expect(uses.map((e) => [e.target, e.via, e.user, e.address, e.data])).toEqual([
      ["proxy-login", "system", null, null, { scope: "global", profile: "acct-a", proxy: PROXY }],
    ]);
    expect(JSON.stringify(await h.audit.page({}, { limit: 1000 }))).not.toContain(PASSWORD);
    expect((await h.audit.check()).ok).toBe(true);
  });

  it("doesn't send the password when its use can't be written down", async () => {
    await setUp();
    await secret();
    await set({ proxy: PROXY, proxySecret: "proxy-login" });
    vi.spyOn(h.audit, "record").mockRejectedValue(new Error("the disk is full"));
    await expect(open()).rejects.toThrow(/the disk is full/);
    expect([h.signIns.length, running()]).toEqual([0, 0]);
  });

  it.each(["http://other.example.com:8080", "http://proxy.example.com:8081", "https://proxy.example.com:8080"])(
    "doesn't send a stored password to %s unless the change says so",
    async (address) => {
      await setUp();
      await set({ proxy: PROXY, proxySecret: "proxy-login" });
      await h.client.call("groups.patch", { params: { name: "team" }, body: { set: { proxy: PROXY, proxySecret: "proxy-login" } } });
      const group = (values: Record<string, unknown>) => h.client.call("groups.patch", { params: { name: "team" }, body: { set: values } });
      for (const change of [set, group]) {
        await expect(change({ proxy: address })).rejects.toThrow(/set proxySecret=proxy-login in the same change.*unset proxySecret/);
        await change({ proxy: address, proxySecret: "proxy-login" });
        await change({ proxy: PROXY, proxySecret: "proxy-login" });
      }
      await h.client.call("profiles.patch", { ...byName, body: { set: { proxy: address }, unset: ["proxySecret"] } });
    },
  );

  it("asks nothing about the password while the address stays", async () => {
    await setUp();
    await set({ proxy: PROXY, proxySecret: "proxy-login" });
    await set({ proxy: "HTTP://Proxy.Example.com:8080" });
    await set({ proxyBypass: ["app.example.com"] });
    await h.client.call("profiles.patch", { ...byName, body: { unset: ["proxy"] } });
    await set({ proxy: "http://other.example.com:1" });
  });

  it("applies the group's proxy to a profile moved into it", async () => {
    await setUp();
    await h.client.call("groups.create", { body: { name: "proxied", settings: { proxy: PROXY } } });
    await h.client.call("profiles.patch", { ...byName, body: { group: "proxied" } });
    await open();
    expect(launchArgs()).toContain(`--proxy-server=${PROXY}`);
  });

  it("masks the proxy's password on its own, as soon as a setting names the secret", async () => {
    await setUp();
    await secret();
    const line = () => h.secrets.maskerForProfile("acct-a").then((mask) => mask(`sent ${PASSWORD}`));
    expect(await line()).toContain(PASSWORD);
    await set({ proxy: PROXY, proxySecret: "proxy-login" });
    expect(await line()).toBe("sent [secret]");
  });

  it("keeps the proxy from operators and agent tokens", async () => {
    await setUp();
    await h.client.call("groups.patch", { params: { name: "team" }, body: { set: { proxy: PROXY, proxySecret: "proxy-login" } } });
    await set({ proxy: PROXY, proxyBypass: ["app.example.com"] });
    await open();
    await h.client.call("users.create", { body: { name: "Olive", role: "operator", password: "an operator password" } });
    const agent = await h.client.call("tokens.create", { body: { name: "bot", scope: "agent" } });
    // A signed-in operator, by their session token.
    const res = await h.app.request("/api/session", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ user: "Olive", password: "an operator password" }),
    });
    const olive = res.headers.get("set-cookie")?.match(/baton_session=([^;]+)/)?.[1] ?? "";
    expect(olive).not.toBe("");
    for (const client of [h.as(agent.token), h.as(olive)]) {
      const profiles = await client.call("profiles.list");
      expect(JSON.stringify(profiles)).not.toMatch(/proxy|app\.example\.com/);
      await expect(client.call("profiles.patch", { ...byName, body: { set: { proxy: PROXY } } })).rejects.toMatchObject({
        code: "forbidden",
      });
      await expect(client.call("profiles.get", byName)).rejects.toMatchObject({ code: "forbidden" });
    }
    expect((await h.client.call("profiles.list"))[0]?.browser?.proxy).toBe(PROXY);
  });

  it("tells a run and its page commands that the browser is proxied, and never the secret", async () => {
    await setUp();
    await secret();
    await set({ proxy: PROXY, proxySecret: "proxy-login" });
    const run = await h.client.call("runs.manual", { body: { profile: "acct-a", url: "https://app.example.com" } });
    await expect.poll(() => h.runProcesses.runs.length, { timeout: 30_000 }).toBe(1);
    const process = h.runProcesses.runs[0];
    expect(process?.sent[0]).toMatchObject({ type: "start", proxied: true });
    process?.emit({ type: "tab", targetId: "tab1" });
    process?.emit({ type: "end", ending: { status: "needs_takeover", reason: "paused", error: null, state: null } });
    const status = () => h.client.call("runs.get", { params: { id: run.id } }).then((r) => r.status);
    await expect.poll(status, { timeout: 30_000 }).toBe("needs_takeover");
    const { claimId } = await h.client.call("runs.claim", { params: { id: run.id }, body: { as: "test" } });
    const command = h.client.call("runs.page", { params: { id: run.id }, body: { claim: claimId, command: { kind: "snapshot" } } });
    command.catch(() => {});
    await expect.poll(() => h.runProcesses.runs.at(-1)?.sent[0]?.type, { timeout: 30_000 }).toBe("tool_open");
    expect(h.runProcesses.runs.at(-1)?.sent[0]).toMatchObject({ proxied: true });
    expect(JSON.stringify(h.runProcesses.runs.map((r) => r.sent))).not.toContain(PASSWORD);
  });
});
