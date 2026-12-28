/**
 * `/api/mcp` of a real server with a real Chrome, reached over TCP by the official client: an automation, a takeover,
 * acting on the page and resuming, and the same answers as `baton mcp` over stdio gives.
 */
import { resolve } from "node:path";
import { Client as McpClient, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import { afterAll, describe, expect, it, vi } from "vitest";
import { answers, CASES } from "./mcp-cases.ts";
import { api, EXAMPLE, home, listing, listings, server, site, useBaton } from "./runs-setup.ts";

const BATON_BIN = resolve("packages/baton/src/bin.ts");
const VISIT = resolve("tests/e2e/automations/visit.ts");

const clients: McpClient[] = [];
let token = "";

async function overHttp(query = ""): Promise<McpClient> {
  const client = new McpClient({ name: "network-agent", version: "1.0.0" });
  await client.connect(
    new StreamableHTTPClientTransport(new URL(`${server.url}/api/mcp${query}`), {
      requestInit: { headers: { authorization: `Bearer ${token}` } },
    }),
  );
  clients.push(client);
  return client;
}

async function overStdio(): Promise<McpClient> {
  const env: Record<string, string> = {};
  for (const [k, v] of Object.entries(process.env)) if (v !== undefined) env[k] = v;
  env.BATON_HOME = home;
  env.BATON_TOKEN = token;
  delete env.BATON_URL;
  const client = new McpClient({ name: "network-agent", version: "1.0.0" });
  // The name a token has over HTTP, so that the answers name the same controller.
  await client.connect(
    new StdioClientTransport({ command: process.execPath, args: [BATON_BIN, "mcp", "--as", "bot"], env, stderr: "pipe" }),
  );
  clients.push(client);
  return client;
}

const text = (result: Awaited<ReturnType<McpClient["callTool"]>>) =>
  (result.content as { text?: string }[]).map((b) => b.text ?? "").join("\n");

describe("MCP over the network", () => {
  useBaton();
  afterAll(async () => {
    for (const client of clients) await client.close().catch(() => {});
  });

  it("runs an automation, is taken over, acts on the page and resumes", async () => {
    await api.call("automations.add", { body: { path: EXAMPLE } });
    await api.call("settings.patch", { body: { set: { remoteApi: true, mcpOverNetwork: true } } });
    ({ token } = await api.call("tokens.create", { body: { name: "bot", scope: "agent" } }));
    const mcp = await overHttp();
    expect((await mcp.listTools()).tools.map((t) => t.name)).toContain("run_upload-listing");
    const call = async (name: string, args: Record<string, unknown>) => {
      const result = await mcp.callTool({ name, arguments: args }, { timeout: 90_000 });
      expect(result.isError, text(result)).toBeFalsy();
      return text(result);
    };

    const stopped = await call("run_upload-listing", { profile: "acct-a", input: { site: site.url, listings: [listing("Kettle")] } });
    expect(stopped).toContain("status: needs takeover");
    const run = /^run:\s*(\S+)/m.exec(stopped)?.[1] ?? "";
    await call("takeover_claim", { run });
    expect((await api.call("runs.get", { params: { id: run } })).controller).toMatchObject({ name: "bot", via: "remote" });
    expect(await call("page_snapshot", { run })).toContain("Username");
    expect(
      await call("page_act", {
        run,
        commands: [
          { kind: "fill", target: { label: "Username" }, value: "demo" },
          { kind: "fill", target: { label: "Password" }, value: "demo123" },
          { kind: "click", target: { role: "button", name: "Sign in" } },
        ],
      }),
    ).toContain("done: 3");
    await call("takeover_resume", { run });
    expect(await call("runs_wait", { run })).toContain("status: done");
    expect((await listings()).map((l) => l.title)).toContain("Kettle");
    await mcp.close();
  }, 180_000);

  it("answers the same as `baton mcp` over stdio", async () => {
    await api.call("automations.add", { body: { path: VISIT } });
    const stdio = await overStdio();
    const first = await answers(stdio, site.url);
    await stdio.close();
    const second = await answers(await overHttp(), site.url);
    expect(second).toHaveLength(CASES.length + 1);
    expect(second).toEqual(first);
    // The cases did what they are there for.
    expect(second.join("\n")).toContain("Copper kettle");
    expect(second.at(-1)).toContain("status: done");
  }, 240_000);

  it("gives back a held run when the client ends its session", async () => {
    const client = new McpClient({ name: "network-agent", version: "1.0.0" });
    const transport = new StreamableHTTPClientTransport(new URL(`${server.url}/api/mcp`), {
      requestInit: { headers: { authorization: `Bearer ${token}` } },
    });
    await client.connect(transport);
    clients.push(client);
    const started = await client.callTool({ name: "takeover_start", arguments: { profile: "acct-a" } }, { timeout: 90_000 });
    const run = /^run:\s*(\S+)/m.exec(text(started))?.[1] ?? "";
    expect((await api.call("runs.get", { params: { id: run } })).controller?.name).toBe("bot");
    await transport.terminateSession();
    await vi.waitFor(async () => expect((await api.call("runs.get", { params: { id: run } })).controller).toBeNull(), { timeout: 30_000 });
    await api.call("runs.stop", { params: { id: run } });
  }, 120_000);
});
