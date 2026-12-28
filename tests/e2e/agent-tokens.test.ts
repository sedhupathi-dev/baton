/**
 * End-to-end tests for agent tokens against a real Baton server, real Chrome on Xvfb,
 * real local Unix socket, and `baton mcp` over stdio.
 */
import { createServer } from "node:http";
import { resolve } from "node:path";
import { ApiError, type PageCommand } from "@baton/shared";
import { localClient } from "@baton/shared/socket";
import { Client as McpClient } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import { describe, expect, it } from "vitest";
import { api, EXAMPLE, home, listing, listings, site, useBaton } from "./runs-setup.ts";

const BATON_BIN = resolve("packages/baton/src/bin.ts");

function connectMcpWithToken(token: string) {
  const env: Record<string, string> = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (v !== undefined) env[k] = v;
  }
  env.BATON_HOME = home;
  env.BATON_TOKEN = token;
  delete env.BATON_URL;

  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [BATON_BIN, "mcp"],
    env,
    stderr: "pipe",
  });
  const client = new McpClient({ name: "agent-e2e", version: "1.0.0" });
  return { client, transport };
}

function firstText(result: Awaited<ReturnType<McpClient["callTool"]>>): string {
  const blocks = result.content as { type: string; text?: string }[];
  return blocks.find((b) => b.type === "text")?.text ?? "";
}

function extractRunId(text: string): string {
  const match = /^run:\s*(\S+)/m.exec(text);
  if (!match?.[1]) throw new Error(`could not find run id in:\n${text}`);
  return match[1];
}

describe("agent tokens (real browser and local socket)", () => {
  useBaton();

  it("runs baton mcp with an agent token over the local socket through takeover, fix, resume, and done", async () => {
    await api.call("automations.add", { body: { path: EXAMPLE } });
    const agentTok = await api.call("tokens.create", { body: { name: "mcp-agent", scope: "agent" } });
    expect(agentTok.scope).toBe("agent");

    // Verify the token is enforced over the local socket even with remoteApi off.
    const socket = resolve(home, "baton.sock");
    const agentSocket = localClient(socket, agentTok.token);
    await expect(agentSocket.call("settings.get")).rejects.toMatchObject({ code: "forbidden" });

    const { client, transport } = connectMcpWithToken(agentTok.token);
    await client.connect(transport);
    try {
      const tools = await client.listTools();
      expect(tools.tools.map((t) => t.name)).toContain("run_upload-listing");

      // Start the example automation: it stops on sign-in for a takeover.
      const started = await client.callTool(
        {
          name: "run_upload-listing",
          arguments: { profile: "acct-a", input: { site: site.url, listings: [listing("Agent kettle")] } },
        },
        { timeout: 60_000 },
      );
      expect(started.isError).toBeFalsy();
      expect(firstText(started)).toContain("status: needs takeover");
      const runId = extractRunId(firstText(started));

      // Claim control.
      const claimed = await client.callTool({ name: "takeover_claim", arguments: { run: runId } }, { timeout: 60_000 });
      expect(claimed.isError).toBeFalsy();

      // Snapshot works.
      const snap = await client.callTool({ name: "page_snapshot", arguments: { run: runId } }, { timeout: 30_000 });
      expect(snap.isError).toBeFalsy();
      expect(firstText(snap)).toContain("Username");

      // The agent gets a (covered) picture of the run it holds, and keeps its claim.
      const shot = await client.callTool({ name: "page_screenshot", arguments: { run: runId } }, { timeout: 30_000 });
      expect(shot.isError).toBeFalsy();
      const image = (shot.content as { type: string; data?: string; mimeType?: string }[]).find((b) => b.type === "image");
      expect(image?.mimeType).toBe("image/png");
      expect(
        Buffer.from(image?.data ?? "", "base64")
          .subarray(1, 4)
          .toString(),
      ).toBe("PNG");

      // Fix sign-in via page_act and resume to completion.
      const act = await client.callTool(
        {
          name: "page_act",
          arguments: {
            run: runId,
            commands: [
              { kind: "fill", target: { label: "Username" }, value: "demo" },
              { kind: "fill", target: { label: "Password" }, value: "demo123" },
              { kind: "click", target: { role: "button", name: "Sign in" } },
            ],
          },
        },
        { timeout: 30_000 },
      );
      expect(act.isError).toBeFalsy();
      expect(firstText(act)).toContain("done: 3");

      const resumed = await client.callTool({ name: "takeover_resume", arguments: { run: runId } }, { timeout: 30_000 });
      expect(resumed.isError).toBeFalsy();

      const waited = await client.callTool({ name: "runs_wait", arguments: { run: runId } }, { timeout: 60_000 });
      expect(waited.isError).toBeFalsy();
      expect(firstText(waited)).toContain("status: done");

      const created = await listings();
      expect(created.some((l) => l.title === "Agent kettle")).toBe(true);
    } finally {
      await client.close();
    }
  }, 120_000);

  it("refuses to read or act on a tab that redirects itself to a non-http(s) scheme, and rejects revoked tokens on the socket", async () => {
    const redirectServer = createServer((_req, res) => {
      res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      res.end(
        `<!doctype html><title>Redirector</title><script>
          const b = new Blob(['<h1>escaped to blob</h1>'], { type: 'text/html' });
          location.href = URL.createObjectURL(b);
        </script>`,
      );
    });
    await new Promise<void>((r) => redirectServer.listen(0, "127.0.0.1", r));
    const addr = redirectServer.address();
    const redirectUrl = `http://127.0.0.1:${typeof addr === "object" && addr ? addr.port : 0}/`;

    const socket = resolve(home, "baton.sock");
    const agentTok = await api.call("tokens.create", { body: { name: "redirect-agent", scope: "agent" } });
    const agentClient = localClient(socket, agentTok.token);

    let runId = "";
    try {
      const manual = await agentClient.call("runs.manual", { body: { profile: "acct-a" } });
      runId = manual.id;
      await expect
        .poll(async () => (await agentClient.call("runs.get", { params: { id: runId } })).status, { timeout: 30_000 })
        .toBe("needs_takeover");
      const { claimId } = await agentClient.call("runs.claim", { params: { id: runId }, body: { as: "redirect-agent" } });

      // Navigate to the HTTP page that redirects itself to a blob: URL.
      // Depending on timing, either goto itself sees blob: and rejects with 403, or the follow-up snapshot sees blob: and rejects with 403.
      let refused: unknown = null;
      try {
        await agentClient.call("runs.page", {
          params: { id: runId },
          body: { claim: claimId, command: { kind: "goto", url: redirectUrl } },
        });
        // Give the page script a moment to complete the blob: redirect, then try to read it.
        await new Promise((r) => setTimeout(r, 300));
        await agentClient.call("runs.page", { params: { id: runId }, body: { claim: claimId, command: { kind: "snapshot" } } });
      } catch (e) {
        refused = e;
      }
      expect(refused).toBeInstanceOf(ApiError);
      expect((refused as ApiError).code).toBe("forbidden");

      // A page that can't be opened leaves Chrome's error page in the tab: not readable, but `goto` is the way out.
      const act = (command: PageCommand) => agentClient.call("runs.page", { params: { id: runId }, body: { claim: claimId, command } });
      await expect(act({ kind: "goto", url: "http://127.0.0.1:1/" })).rejects.toMatchObject({ code: "page_failed" });
      await expect(act({ kind: "snapshot" })).rejects.toMatchObject({ code: "forbidden" });
      expect((await act({ kind: "goto", url: `${site.url}/login` })).url).toBe(`${site.url}/login`);
      expect((await act({ kind: "snapshot" })).text).toContain("Username");

      // Revoke the agent token and verify it is rejected (401) on the socket, never falling back to full rights.
      await api.call("tokens.revoke", { params: { id: agentTok.id } });
      await expect(agentClient.call("groups.list")).rejects.toMatchObject({ code: "unauthorized" });
      await expect(agentClient.call("status")).rejects.toMatchObject({ code: "unauthorized" });
    } finally {
      if (runId) await api.call("runs.stop", { params: { id: runId } }).catch(() => {});
      // Chrome keeps idle connections open; without this, close() waits for them.
      redirectServer.closeAllConnections();
      await new Promise<void>((r) => redirectServer.close(() => r()));
    }
  }, 90_000);
});
