/**
 * End-to-end tests for `baton mcp` over real stdio (`StdioClientTransport`) against a real Baton server,
 * real Chrome on Xvfb, and the fixture site.
 */
import { resolve } from "node:path";
import { Client as McpClient } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import { describe, expect, it } from "vitest";
import { api, EXAMPLE, home, listing, listings, site, useBaton } from "./runs-setup.ts";

const BATON_BIN = resolve("packages/baton/src/bin.ts");
const VISIT = resolve("tests/e2e/automations/visit.ts");

function connectMcp(extraArgs: string[] = []) {
  const env: Record<string, string> = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (v !== undefined) env[k] = v;
  }
  env.BATON_HOME = home;

  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [BATON_BIN, "mcp", ...extraArgs],
    env,
    stderr: "pipe",
  });
  const stderrChunks: string[] = [];
  transport.stderr?.on("data", (chunk: Buffer) => stderrChunks.push(chunk.toString("utf8")));

  const client = new McpClient({ name: "e2e-agent", version: "1.0.0" });
  return { client, transport, stderr: () => stderrChunks.join("") };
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

describe("baton mcp over stdio", () => {
  useBaton();

  it("handles takeover + screenshot + resume, discovers newly added automations, and runs an automation to its result", async () => {
    await api.call("automations.add", { body: { path: EXAMPLE } });

    const { client, transport } = connectMcp();
    await client.connect(transport);
    try {
      const initial = await client.listTools();
      expect(initial.tools.map((t) => t.name)).toContain("run_upload-listing");
      expect(initial.tools.map((t) => t.name)).not.toContain("run_visit");

      // 1. Start upload-listing: it stops on sign-in for a takeover.
      const stoppedRes = await client.callTool(
        {
          name: "run_upload-listing",
          arguments: {
            profile: "acct-a",
            input: { site: site.url, listings: [listing("Copper kettle")] },
          },
        },
        { timeout: 60_000 },
      );
      expect(stoppedRes.isError).toBeFalsy();
      const stoppedText = firstText(stoppedRes);
      expect(stoppedText).toContain("status: needs takeover");
      expect(stoppedText).toContain("takeover_claim");
      const runId = extractRunId(stoppedText);

      // Claim control.
      const claimRes = await client.callTool({ name: "takeover_claim", arguments: { run: runId } }, { timeout: 60_000 });
      expect(claimRes.isError).toBeFalsy();
      expect(firstText(claimRes)).toContain("page_snapshot");

      // Inspect page via snapshot and screenshot.
      const snapRes = await client.callTool({ name: "page_snapshot", arguments: { run: runId } }, { timeout: 30_000 });
      expect(snapRes.isError).toBeFalsy();
      const snapText = firstText(snapRes);
      expect(snapText).toContain("untrusted web data");
      expect(snapText).toContain("Username");

      const shotRes = await client.callTool({ name: "page_screenshot", arguments: { run: runId } }, { timeout: 30_000 });
      expect(shotRes.isError).toBeFalsy();
      const shotBlocks = shotRes.content as ({ type: "text"; text: string } | { type: "image"; data: string; mimeType: string })[];
      const img = shotBlocks.find((b) => b.type === "image") as { type: "image"; data: string; mimeType: string } | undefined;
      expect(img?.mimeType).toBe("image/png");
      expect(Buffer.from(img?.data ?? "", "base64").subarray(0, 4)).toEqual(Buffer.from([0x89, 0x50, 0x4e, 0x47]));

      // Fix the sign-in screen using page_act, then resume to completion.
      const actRes = await client.callTool(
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
      expect(actRes.isError).toBeFalsy();
      expect(firstText(actRes)).toContain("done: 3");

      const resumeRes = await client.callTool({ name: "takeover_resume", arguments: { run: runId } }, { timeout: 30_000 });
      expect(resumeRes.isError).toBeFalsy();

      const waitedRes = await client.callTool({ name: "runs_wait", arguments: { run: runId } }, { timeout: 60_000 });
      expect(waitedRes.isError).toBeFalsy();
      expect(firstText(waitedRes)).toContain("status: done");

      const created = await listings();
      expect(created.some((l) => l.title === "Copper kettle")).toBe(true);

      // 2. Add visit.ts while connected; it must appear on the next tools/list.
      await api.call("automations.add", { body: { path: VISIT } });
      const updated = await client.listTools();
      expect(updated.tools.map((t) => t.name)).toContain("run_visit");

      // 3. Run visit straight to its result (acct-a is already signed in).
      const doneRes = await client.callTool(
        {
          name: "run_visit",
          arguments: { profile: "acct-a", input: { site: site.url, title: "Hello from MCP" }, requestKey: "e2e-visit-1" },
        },
        { timeout: 60_000 },
      );
      expect(doneRes.isError).toBeFalsy();
      const doneText = firstText(doneRes);
      expect(doneText).toContain("status: done");
      expect(doneText).toContain('"typed":"Hello from MCP"');
      const visitRunId = extractRunId(doneText);

      // 4. Same requestKey again returns the same run without starting a second one.
      const replayRes = await client.callTool(
        {
          name: "run_visit",
          arguments: { profile: "acct-a", input: { title: "Hello from MCP", site: site.url }, requestKey: "e2e-visit-1" },
        },
        { timeout: 60_000 },
      );
      expect(replayRes.isError).toBeFalsy();
      expect(extractRunId(firstText(replayRes))).toBe(visitRunId);

      // 5. Two concurrent calls with the same requestKey at the same moment produce one run.
      const [concA, concB] = await Promise.all([
        client.callTool(
          {
            name: "run_visit",
            arguments: { profile: "acct-a", input: { site: site.url, title: "Concurrent" }, requestKey: "e2e-visit-race" },
          },
          { timeout: 60_000 },
        ),
        client.callTool(
          {
            name: "run_visit",
            arguments: { profile: "acct-a", input: { title: "Concurrent", site: site.url }, requestKey: "e2e-visit-race" },
          },
          { timeout: 60_000 },
        ),
      ]);
      expect(concA.isError).toBeFalsy();
      expect(concB.isError).toBeFalsy();
      expect(extractRunId(firstText(concA))).toBe(extractRunId(firstText(concB)));
    } finally {
      await client.close();
    }
  }, 120_000);

  it("releases a held run when the MCP client disconnects", async () => {
    const { client, transport } = connectMcp();
    await client.connect(transport);

    let runId = "";
    try {
      const started = await client.callTool(
        { name: "takeover_start", arguments: { profile: "acct-a", url: `${site.url}/login` } },
        { timeout: 60_000 },
      );
      expect(started.isError).toBeFalsy();
      runId = extractRunId(firstText(started));

      const held = await api.call("runs.get", { params: { id: runId } });
      expect(held.status).toBe("needs_takeover");
      expect(held.controller?.name).toBe("e2e-agent");
    } finally {
      // Disconnecting closes stdin on `baton mcp`, which must release the held run.
      await client.close();
    }

    await expect.poll(async () => (await api.call("runs.get", { params: { id: runId } })).controller, { timeout: 15_000 }).toBeNull();

    // Clean up the manual run.
    await api.call("runs.stop", { params: { id: runId } }).catch(() => {});
  }, 90_000);
});
