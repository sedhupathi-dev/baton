import { PassThrough } from "node:stream";
import { ApiError, type Automation, type Client, type RunDetail } from "@baton/shared";
import { Client as McpClient } from "@modelcontextprotocol/client";
import { InMemoryTransport } from "@modelcontextprotocol/server";
import { describe, expect, it } from "vitest";
import { UNTRUSTED_PAGE_HEADER } from "./answers.ts";
import { ClaimStore } from "./claims.ts";
import { createBatonMcpServer } from "./server.ts";
import { startMcpStdio } from "./start.ts";
import { fixedTools } from "./tools.ts";

function makeAutomation(name: string, describeText = "Example automation"): Automation {
  return {
    name,
    path: `/automations/${name}.ts`,
    addedAt: "2026-12-26T00:00:00.000Z",
    loadedAt: "2026-12-26T00:00:00.000Z",
    error: null,
    info: {
      name,
      describe: describeText,
      sites: [],
      start: "open",
      steps: [{ name: "open", describe: null, once: false }],
      actions: [],
      hooks: [],
      screens: [],
      pace: "normal",
      networkRetry: true,
      items: false,
      inputSchema: { type: "object", properties: { title: { type: "string" } }, required: ["title"] },
    },
  };
}

function makeRun(id: string, status: RunDetail["status"], overrides: Partial<RunDetail> = {}): RunDetail {
  return {
    id,
    automation: "upload-listing",
    profile: "acct-a",
    status,
    createdAt: "2026-12-26T00:00:00.000Z",
    startedAt: "2026-12-26T00:00:01.000Z",
    endedAt: status === "done" ? "2026-12-26T00:00:05.000Z" : null,
    step: "open",
    item: null,
    reason: null,
    error: null,
    priority: 0,
    notBefore: null,
    waitingFor: null,
    pace: "normal",
    controller: null,
    controlRequest: null,
    handoverAtEnd: false,
    atEnd: false,
    input: {},
    state: null,
    result: status === "done" ? { ok: true } : null,
    unfinishedStep: null,
    solveCheck: null,
    files: [],
    stats: null,
    ...overrides,
  };
}

async function connectInMemory(options: Parameters<typeof createBatonMcpServer>[0]) {
  const server = createBatonMcpServer(options);
  const client = new McpClient({ name: "test-agent", version: "1.0.0" });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
  return {
    client,
    server,
    close: async () => {
      await client.close();
      await server.close();
    },
  };
}

describe("fixed tool list budget, annotations, and page_act schema", () => {
  it("stays under 8,000 characters of JSON, has no eval tool, and omits screenshot from page_act", () => {
    const tools = fixedTools(false);
    const jsonSize = JSON.stringify(tools).length;
    expect(jsonSize).toBeLessThan(8_000);
    expect(tools.some((t) => t.name.includes("eval"))).toBe(false);

    const byName = new Map(tools.map((t) => [t.name, t]));
    expect(byName.get("page_act")?.annotations).toEqual({ readOnlyHint: false, destructiveHint: true, openWorldHint: true });
    expect(byName.get("takeover_resume")?.annotations).toEqual({ readOnlyHint: false, destructiveHint: true, openWorldHint: true });
    expect(byName.get("takeover_park")?.annotations).toEqual({ readOnlyHint: false, destructiveHint: true });
    expect(byName.get("takeover_start")?.annotations).toEqual({ readOnlyHint: false, destructiveHint: false, openWorldHint: true });
    expect(byName.get("takeover_claim")?.annotations).toEqual({ readOnlyHint: false, destructiveHint: false });
    expect(byName.get("takeover_release")?.annotations).toEqual({ readOnlyHint: false, destructiveHint: false });
    expect(byName.get("page_snapshot")?.annotations).toEqual({ readOnlyHint: true, destructiveHint: false, openWorldHint: true });
    expect(byName.get("page_screenshot")?.annotations).toEqual({ readOnlyHint: true, destructiveHint: false, openWorldHint: true });
    expect(byName.get("runs_list")?.annotations).toEqual({ readOnlyHint: true, destructiveHint: false });

    const pageActJson = JSON.stringify(byName.get("page_act")?.inputSchema);
    expect(pageActJson).not.toContain('"screenshot"');
    expect(pageActJson).not.toContain('"fullPage"');
  });
});

describe("createBatonMcpServer", () => {
  it("lists fixed tools even when the server is not running, and calls explain how to start it", async () => {
    const conn = await connectInMemory({
      getClient: async () => {
        throw new Error("no baton server on this machine (/tmp/missing.sock is missing)");
      },
      claims: new ClaimStore(),
    });
    try {
      const { tools } = await conn.client.listTools();
      expect(tools.map((t) => t.name)).toContain("runs_list");
      expect(tools.map((t) => t.name)).toContain("page_snapshot");

      const res = await conn.client.callTool({ name: "runs_list", arguments: {} });
      expect(res.isError).toBe(true);
      expect((res.content as { type: string; text: string }[])[0]?.text).toContain("baton serve");
    } finally {
      await conn.close();
    }
  });

  it("supports --only and --no-takeover, including web-UI guidance and tailored instructions", async () => {
    const api: Client = {
      call: (async (name: string) => {
        if (name === "automations.list") return [makeAutomation("a-one"), makeAutomation("b-two")];
        if (name === "runs.get") return makeRun("r1", "needs_takeover", { reason: "Captcha" });
        throw new Error(`unexpected ${name}`);
      }) as Client["call"],
      fetchFile: async () => ({ data: new Uint8Array(), contentType: "image/png" }),
    };

    const conn = await connectInMemory({
      getClient: async () => api,
      claims: new ClaimStore(),
      only: new Set(["a-one"]),
      noTakeover: true,
    });
    try {
      const instructions = conn.client.getInstructions() ?? "";
      expect(instructions).toContain("web UI");
      expect(instructions).toContain("untrusted");
      expect(instructions).not.toContain("takeover_claim");

      const { tools } = await conn.client.listTools();
      const names = tools.map((t) => t.name);
      expect(names).toContain("run_a-one");
      expect(names).not.toContain("run_b-two");
      expect(names).not.toContain("takeover_claim");
      expect(names).not.toContain("page_snapshot");

      const shown = await conn.client.callTool({ name: "runs_show", arguments: { run: "r1" } });
      const shownText = (shown.content as { text: string }[])[0]?.text ?? "";
      expect(shownText).toContain("web UI");
      expect(shownText).not.toContain("takeover_claim");

      const blocked = await conn.client.callTool({ name: "takeover_claim", arguments: { run: "r1" } });
      expect(blocked.isError).toBe(true);
      expect((blocked.content as { text: string }[])[0]?.text).toContain("--no-takeover");
    } finally {
      await conn.close();
    }
  });

  it("queries active and parked runs separately on unfiltered runs_list, merges newest first, and reports totals", async () => {
    const queries: unknown[] = [];
    const api: Client = {
      call: (async (name: string, args?: unknown) => {
        if (name === "runs.list") {
          const query = (args as { query?: Record<string, unknown> })?.query ?? {};
          queries.push(query);
          if (query.active === true) {
            return {
              runs: [
                makeRun("r-active-new", "running", { createdAt: "2026-12-26T05:00:00.000Z" }),
                makeRun("r-active-old", "needs_takeover", { createdAt: "2026-12-26T02:00:00.000Z" }),
              ],
              next: null,
              total: 15,
            };
          }
          if (query.status === "parked") {
            return {
              runs: [makeRun("r-parked-mid", "parked", { createdAt: "2026-12-26T03:00:00.000Z" })],
              next: null,
              total: 10,
            };
          }
        }
        throw new Error(`unexpected ${name}`);
      }) as Client["call"],
      fetchFile: async () => ({ data: new Uint8Array(), contentType: "image/png" }),
    };

    const conn = await connectInMemory({ getClient: async () => api, claims: new ClaimStore() });
    try {
      const res = await conn.client.callTool({ name: "runs_list", arguments: { limit: 2 } });
      expect(res.isError).toBeFalsy();
      const text = (res.content as { text: string }[])[0]?.text ?? "";
      expect(queries).toEqual([
        { active: true, limit: 2 },
        { status: "parked", limit: 2 },
      ]);
      const lines = text.split("\n");
      expect(lines[0]).toContain("r-active-new");
      expect(lines[1]).toContain("r-parked-mid");
      expect(text).toContain("Showing 2 of 25 matching runs.");
    } finally {
      await conn.close();
    }
  });

  it("stops a manual run if takeover_start is cancelled before control, but keeps it on plain timeout", async () => {
    const stopped: string[] = [];
    const api: Client = {
      call: (async (name: string, args?: unknown) => {
        if (name === "runs.manual") return makeRun("m-1", "queued");
        if (name === "runs.get") return makeRun("m-1", "queued", { waitingFor: "no free browser" });
        if (name === "runs.stop") {
          stopped.push((args as { params: { id: string } }).params.id);
          return makeRun("m-1", "stopped");
        }
        throw new Error(`unexpected ${name}`);
      }) as Client["call"],
      fetchFile: async () => ({ data: new Uint8Array(), contentType: "image/png" }),
    };

    // 1. Plain timeout: keep the run and tell the agent runs_wait, then takeover_claim.
    const connTimeout = await connectInMemory({
      getClient: async () => api,
      claims: new ClaimStore(),
      waitTimeoutMs: 30,
      pollMs: 10,
    });
    try {
      const res = await connTimeout.client.callTool({ name: "takeover_start", arguments: { profile: "acct-a" } });
      expect(res.isError).toBeFalsy();
      expect((res.content as { text: string }[])[0]?.text).toContain("runs_wait, then takeover_claim");
      expect(stopped).toEqual([]);
    } finally {
      await connTimeout.close();
    }

    // 2. Cancelled before control: stop the manual run.
    const connCancel = await connectInMemory({
      getClient: async () => api,
      claims: new ClaimStore(),
      waitTimeoutMs: 5_000,
      pollMs: 10,
    });
    try {
      const ac = new AbortController();
      setTimeout(() => ac.abort(), 25);
      await connCancel.client.callTool({ name: "takeover_start", arguments: { profile: "acct-a" } }, { signal: ac.signal }).catch(() => {});
      await expect.poll(() => stopped, { timeout: 2_000 }).toEqual(["m-1"]);
    } finally {
      await connCancel.close();
    }
  });

  it("forgets expired or rejected claims, rejects screenshot in page_act, and marks page_failed as untrusted", async () => {
    const claims = new ClaimStore();
    claims.set("r-exp", "c-old", "test-agent");

    let pageCalls = 0;
    const api: Client = {
      call: (async (name: string) => {
        if (name === "runs.get") return makeRun("r-exp", "needs_takeover", { controller: null });
        if (name === "runs.page") {
          pageCalls += 1;
          if (pageCalls === 1) throw new ApiError("page_failed", "element <b>evil</b> not visible");
          throw new ApiError("conflict", "claim expired");
        }
        throw new Error(`unexpected ${name}`);
      }) as Client["call"],
      fetchFile: async () => ({ data: new Uint8Array(), contentType: "image/png" }),
    };

    const conn = await connectInMemory({ getClient: async () => api, claims });
    try {
      // runs_show notices controller is null -> not held, forgets claim.
      const shown = await conn.client.callTool({ name: "runs_show", arguments: { run: "r-exp" } });
      const shownText = (shown.content as { text: string }[])[0]?.text ?? "";
      expect(shownText).toContain("takeover_claim");
      expect(claims.get("r-exp")).toBeUndefined();

      // Re-add claim: page_failed includes untrusted header and keeps claim.
      claims.set("r-exp", "c-2", "test-agent");
      const failed = await conn.client.callTool({ name: "page_snapshot", arguments: { run: "r-exp" } });
      expect(failed.isError).toBe(true);
      expect((failed.content as { text: string }[])[0]?.text.startsWith(UNTRUSTED_PAGE_HEADER)).toBe(true);
      expect(claims.get("r-exp")).toBe("c-2");

      // screenshot is rejected by page_act without calling the server.
      const badAct = await conn.client.callTool({
        name: "page_act",
        arguments: { run: "r-exp", commands: [{ kind: "screenshot" }] },
      });
      expect(badAct.isError).toBe(true);
      expect((badAct.content as { text: string }[])[0]?.text).toContain('unsupported kind "screenshot"');

      // conflict error when claim actually expired forgets the claim (reconciled via runs.get).
      const rejected = await conn.client.callTool({ name: "page_snapshot", arguments: { run: "r-exp" } });
      expect(rejected.isError).toBe(true);
      expect(claims.get("r-exp")).toBeUndefined();
    } finally {
      await conn.close();
    }
  });

  it("keeps a valid claim on conflict while control is pending or when the tab is gone so park still works", async () => {
    const claims = new ClaimStore();
    claims.set("r-pending", "c-pending", "test-agent");
    claims.set("r-notab", "c-notab", "test-agent");

    const parkedWith: { id: string; claim?: string }[] = [];
    const api: Client = {
      call: (async (name: string, args?: unknown) => {
        const id = (args as { params?: { id?: string } })?.params?.id;
        if (name === "runs.page") {
          if (id === "r-pending") throw new ApiError("conflict", "run r-pending isn't waiting for a takeover (it's running)");
          if (id === "r-notab") throw new ApiError("conflict", "run r-notab has no open tab any more; park it, and resume it later");
        }
        if (name === "runs.get") {
          if (id === "r-pending") {
            return makeRun("r-pending", "running", {
              controlRequest: { name: "test-agent", via: "cli", when: "step", since: "2026-12-26T00:00:00.000Z" },
            });
          }
          if (id === "r-notab") {
            return makeRun("r-notab", "needs_takeover", {
              controller: { name: "test-agent", via: "cli", since: "2026-12-26T00:00:00.000Z", lastActiveAt: "2026-12-26T00:00:00.000Z" },
            });
          }
        }
        if (name === "runs.park") {
          const body = (args as { body?: { claim?: string } })?.body;
          parkedWith.push({ id: id ?? "", ...(body?.claim ? { claim: body.claim } : {}) });
          return makeRun(id ?? "", "parked");
        }
        throw new Error(`unexpected ${name}`);
      }) as Client["call"],
      fetchFile: async () => ({ data: new Uint8Array(), contentType: "image/png" }),
    };

    const conn = await connectInMemory({ getClient: async () => api, claims });
    try {
      // 1. Conflict while control is still being handed over: claim must be kept.
      const pendingRes = await conn.client.callTool({ name: "page_snapshot", arguments: { run: "r-pending" } });
      expect(pendingRes.isError).toBe(true);
      expect(claims.get("r-pending")).toBe("c-pending");

      // 2. Conflict because tab closed while we still hold the run: claim must be kept so takeover_park sends it.
      const noTabRes = await conn.client.callTool({
        name: "page_act",
        arguments: { run: "r-notab", commands: [{ kind: "snapshot" }] },
      });
      expect(noTabRes.isError).toBe(true);
      expect(claims.get("r-notab")).toBe("c-notab");

      const parked = await conn.client.callTool({ name: "takeover_park", arguments: { run: "r-notab", reason: "tab closed" } });
      expect(parked.isError).toBeFalsy();
      expect(parkedWith).toEqual([{ id: "r-notab", claim: "c-notab" }]);
      expect(claims.get("r-notab")).toBeUndefined();
    } finally {
      await conn.close();
    }
  });

  it("sends page_act as one batch, reports batch.failed as a tool error with done count and snapshot, and forwards requestKey", async () => {
    const claims = new ClaimStore();
    claims.set("r-1", "c-1", "test-agent");

    const pageCommands: unknown[] = [];
    const startBodies: unknown[] = [];
    let batchCall = 0;

    const api: Client = {
      call: (async (name: string, args?: unknown) => {
        if (name === "automations.list") return [makeAutomation("upload-listing")];
        if (name === "runs.start") {
          startBodies.push((args as { body: unknown }).body);
          return makeRun("r-req", "done", { result: { ok: true } });
        }
        if (name === "runs.page") {
          const cmd = (args as { body: { command: unknown } }).body.command;
          pageCommands.push(cmd);
          batchCall += 1;
          if (batchCall === 1) {
            return {
              url: "https://app.example.com/step2",
              title: "Step 2",
              text: "- heading Step 2 [ref=e1]",
              file: null,
              batch: { done: 2, failed: null },
            };
          }
          return {
            url: "https://app.example.com/step2",
            title: "Step 2",
            text: "- button Submit [ref=e2]",
            file: null,
            batch: { done: 1, failed: { index: 1, error: 'element "Save" not found' } },
          };
        }
        throw new Error(`unexpected ${name}`);
      }) as Client["call"],
      fetchFile: async () => ({ data: new Uint8Array(), contentType: "image/png" }),
    };

    const conn = await connectInMemory({ getClient: async () => api, claims });
    try {
      // 1. Successful batch: sent as a single `kind: "batch"` command.
      const ok = await conn.client.callTool({
        name: "page_act",
        arguments: {
          run: "r-1",
          commands: [{ kind: "click", target: { ref: "e1" } }, { kind: "snapshot" }],
        },
      });
      expect(ok.isError).toBeFalsy();
      expect(pageCommands).toHaveLength(1);
      expect(pageCommands[0]).toEqual({
        kind: "batch",
        commands: [
          { kind: "click", target: { ref: "e1" } },
          { kind: "snapshot", view: "usable" }, // the same default as page_snapshot, so `changes` has something to compare with
        ],
      });
      const okText = (ok.content as { text: string }[])[0]?.text ?? "";
      expect(okText.startsWith(UNTRUSTED_PAGE_HEADER)).toBe(true);
      expect(okText).toContain("done: 2");
      expect(okText).toContain("- heading Step 2 [ref=e1]");

      // 2. Partial failure (`batch.failed`): returned as tool error with done count and last snapshot text.
      const partial = await conn.client.callTool({
        name: "page_act",
        arguments: {
          run: "r-1",
          commands: [{ kind: "snapshot" }, { kind: "click", target: { role: "button", name: "Save" } }],
        },
      });
      expect(partial.isError).toBe(true);
      const partialText = (partial.content as { text: string }[])[0]?.text ?? "";
      expect(partialText.startsWith(UNTRUSTED_PAGE_HEADER)).toBe(true);
      expect(partialText).toContain("done: 1");
      expect(partialText).toContain('failed at command 1: element "Save" not found');
      expect(partialText).toContain("- button Submit [ref=e2]");

      // 3. page_snapshot defaults to view="usable", forwards view/changes/within, and does not cut near-40k snapshots.
      const tail =
        '# Truncated: 3 more lines omitted (over 40,000 characters). Use within="<ref>" (or --within <ref>) to inspect a smaller area.';
      const nearLimit = `${"a".repeat(40_000 - tail.length - 1)}\n${tail}`;
      const snapCalls: unknown[] = [];
      const snapApi: Client = {
        call: (async (name: string, args?: unknown) => {
          if (name === "runs.page") {
            snapCalls.push((args as { body: { command: unknown } }).body.command);
            return { url: "https://app.example.com/big", title: "Big", text: nearLimit, file: null };
          }
          throw new Error(`unexpected ${name}`);
        }) as Client["call"],
        fetchFile: async () => ({ data: new Uint8Array(), contentType: "image/png" }),
      };
      const snapConn = await connectInMemory({ getClient: async () => snapApi, claims });
      try {
        const defSnap = await snapConn.client.callTool({ name: "page_snapshot", arguments: { run: "r-1" } });
        expect(defSnap.isError).toBeFalsy();
        expect(snapCalls[0]).toEqual({ kind: "snapshot", view: "usable" });
        const defText = (defSnap.content as { text: string }[])[0]?.text ?? "";
        expect(defText.endsWith(tail)).toBe(true);
        expect(defText).not.toContain("[truncated:");

        await snapConn.client.callTool({
          name: "page_snapshot",
          arguments: { run: "r-1", view: "full", changes: true, within: "a1-1-e2" },
        });
        expect(snapCalls[1]).toEqual({ kind: "snapshot", view: "full", changes: true, within: "a1-1-e2" });

        await snapConn.client.callTool({
          name: "page_act",
          arguments: {
            run: "r-1",
            commands: [{ kind: "snapshot", view: "usable", changes: true, within: "a1-1-e2" }],
          },
        });
        expect(snapCalls[2]).toEqual({
          kind: "batch",
          commands: [{ kind: "snapshot", view: "usable", changes: true, within: "a1-1-e2" }],
        });
      } finally {
        await snapConn.close();
      }

      // 3. `run_<name>` forwards `requestKey` to `runs.start`.
      const ran = await conn.client.callTool({
        name: "run_upload-listing",
        arguments: { profile: "acct-a", input: { title: "Lamp" }, requestKey: "req-abc-123" },
      });
      expect(ran.isError).toBeFalsy();
      expect(startBodies[0]).toEqual({
        automation: "upload-listing",
        profile: "acct-a",
        input: { title: "Lamp" },
        requestKey: "req-abc-123",
      });
    } finally {
      await conn.close();
    }
  });

  it("keeps claim IDs internal, fetches screenshots over the API, and refreshes unknown automation names", async () => {
    let automations: Automation[] = [makeAutomation("first")];
    const claims = new ClaimStore();
    const seenClaims: string[] = [];

    const api: Client = {
      call: (async (name: string, args?: unknown) => {
        if (name === "automations.list") return automations;
        if (name === "runs.start") {
          const body = (args as { body: { automation: string } }).body;
          return makeRun("run-new", "done", { automation: body.automation, result: { started: body.automation } });
        }
        if (name === "runs.claim") {
          return {
            claimId: "claim-123",
            run: makeRun("run-1", "needs_takeover", {
              controller: { name: "test-agent", via: "cli", since: "2026-12-26T00:00:00.000Z", lastActiveAt: "2026-12-26T00:00:00.000Z" },
            }),
          };
        }
        if (name === "runs.page") {
          const body = (args as { body: { claim: string; command: { kind: string } } }).body;
          seenClaims.push(body.claim);
          return {
            url: "https://app.example.com/form",
            title: "Form",
            text: null,
            file: { name: "shot.png", path: "/server/only/shot.png" },
          };
        }
        if (name === "runs.release") {
          const body = (args as { body: { claim: string } }).body;
          seenClaims.push(body.claim);
          return makeRun("run-1", "needs_takeover");
        }
        throw new Error(`unexpected ${name}`);
      }) as Client["call"],
      fetchFile: async (path) => {
        expect(path).toBe("/api/runs/run-1/files/shot.png?claim=claim-123");
        return { data: new Uint8Array([137, 80, 78, 71]), contentType: "image/png" };
      },
    };

    const conn = await connectInMemory({ getClient: async () => api, claims });
    try {
      // Claim run-1: claimId must not appear in response text.
      const claimed = await conn.client.callTool({ name: "takeover_claim", arguments: { run: "run-1" } });
      expect(claimed.isError).toBeFalsy();
      const claimText = (claimed.content as { text: string }[])[0]?.text ?? "";
      expect(claimText).not.toContain("claim-123");
      expect(claims.get("run-1")).toBe("claim-123");

      // Screenshot returns untrusted header + base64 PNG image fetched via API.
      const shot = await conn.client.callTool({ name: "page_screenshot", arguments: { run: "run-1" } });
      expect(shot.isError).toBeFalsy();
      const blocks = shot.content as ({ type: "text"; text: string } | { type: "image"; data: string; mimeType: string })[];
      expect(blocks[0]?.type).toBe("text");
      expect((blocks[0] as { text: string }).text.startsWith(UNTRUSTED_PAGE_HEADER)).toBe(true);
      expect(blocks[1]).toEqual({ type: "image", data: Buffer.from([137, 80, 78, 71]).toString("base64"), mimeType: "image/png" });

      // Automation added after initial list is discovered on direct call.
      automations = [makeAutomation("first"), makeAutomation("added-later")];
      const ran = await conn.client.callTool({ name: "run_added-later", arguments: { profile: "acct-a", input: { title: "Hi" } } });
      expect(ran.isError).toBeFalsy();
      expect((ran.content as { text: string }[])[0]?.text).toContain("added-later");

      // Release removes claim from store.
      const rel = await conn.client.callTool({ name: "takeover_release", arguments: { run: "run-1" } });
      expect(rel.isError).toBeFalsy();
      expect(claims.size).toBe(0);
      expect(seenClaims).toEqual(["claim-123", "claim-123"]);
    } finally {
      await conn.close();
    }
  });
});

describe("startMcpStdio disconnect release", () => {
  it("releases held claims when stdin closes", async () => {
    const released: string[] = [];
    const claims = new ClaimStore();
    claims.set("run-a", "claim-a", "test-agent");
    claims.set("run-b", "claim-b", "test-agent");

    const api: Client = {
      call: (async (name: string, args?: unknown) => {
        if (name === "runs.release") {
          released.push((args as { params: { id: string } }).params.id);
          return makeRun("run-a", "needs_takeover");
        }
        return [];
      }) as Client["call"],
      fetchFile: async () => ({ data: new Uint8Array(), contentType: "image/png" }),
    };

    const stdin = new PassThrough();
    const stdout = new PassThrough();
    const serverPromise = startMcpStdio({
      getClient: async () => api,
      claims,
      stdin,
      stdout,
      onError: () => {},
    });

    stdin.end();
    await serverPromise;
    expect(released.sort()).toEqual(["run-a", "run-b"]);
    expect(claims.size).toBe(0);
  });
});

describe("a claim the server names itself", () => {
  it("is held under that name, so a signed-in user's agent keeps the run", async () => {
    const held = makeRun("r1", "needs_takeover", {
      controller: { name: "anna (bot)", via: "cli", since: "2026-12-26T00:00:00.000Z", lastActiveAt: "2026-12-26T00:00:00.000Z" },
    });
    const api: Client = {
      call: (async (name: string) => (name === "runs.claim" ? { claimId: "cl1", run: held } : held)) as Client["call"],
      fetchFile: async () => ({ data: new Uint8Array(), contentType: "image/png" }),
    };
    const claims = new ClaimStore();
    const conn = await connectInMemory({ getClient: async () => api, claims });
    try {
      await conn.client.callTool({ name: "takeover_claim", arguments: { run: "r1" } });
      await conn.client.callTool({ name: "runs_show", arguments: { run: "r1" } });
      expect(claims.get("r1")).toBe("cl1");
    } finally {
      await conn.close();
    }
  });
});
