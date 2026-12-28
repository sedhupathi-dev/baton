/**
 * One list of tool calls for both ways into MCP (`baton mcp` over stdio and `/api/mcp`): what each answers, with what
 * differs from one go to the next taken out, so that the two lists can be compared.
 */
import type { Client as McpClient } from "@modelcontextprotocol/client";

type Args = Record<string, unknown>;
/** `runs`: the ids the calls so far answered with, in order. */
type Case = [tool: string, args: (runs: string[], site: string) => Args];

const VISIT_CASE: Case = ["run_visit", (_, site) => ({ profile: "acct-a", input: { site, title: "Same either way" } })];

export const CASES: Case[] = [
  ["profiles_list", () => ({})],
  ["runs_show", () => ({ run: "no-such-run" })],
  ["no_such_tool", () => ({})],
  VISIT_CASE,
  ["runs_show", (runs) => ({ run: runs[0] })],
  ["runs_wait", (runs) => ({ run: runs[0] })],
  ["takeover_release", (runs) => ({ run: runs[0] })],
  ["page_snapshot", (runs) => ({ run: runs[0] })],
  ["takeover_claim", (runs) => ({ run: runs[0] })],
  ["takeover_start", (_, site) => ({ profile: "acct-a", url: `${site}/listings/new` })],
  ["page_act", (runs) => ({ run: runs[1], commands: [{ kind: "fill", target: { label: "Title", exact: true }, value: "Copper kettle" }] })],
  ["page_act", (runs) => ({ run: runs[1], commands: [{ kind: "eval", code: "1" }] })],
  ["page_snapshot", (runs) => ({ run: runs[1], view: "full" })],
  ["page_screenshot", (runs) => ({ run: runs[1] })],
  ["takeover_release", (runs) => ({ run: runs[1] })],
  ["takeover_claim", (runs) => ({ run: runs[1] })],
  ["takeover_resume", (runs) => ({ run: runs[1] })],
  ["runs_wait", (runs) => ({ run: runs[1] })],
];

export async function answers(client: McpClient, site: string): Promise<string[]> {
  const runs: string[] = [];
  const out = [`tools: ${(await client.listTools()).tools.map((t) => JSON.stringify(t)).join("\n")}`];
  for (const [tool, args] of CASES) {
    const result = await client.callTool({ name: tool, arguments: args(runs, site) }, { timeout: 90_000 });
    const blocks = result.content as { type: string; text?: string }[];
    let text = blocks.map((b) => b.text ?? b.type).join("\n");
    const id = /^run:\s*(\S+)/m.exec(text)?.[1];
    if (id && !runs.includes(id)) runs.push(id);
    for (const [i, run] of runs.entries()) text = text.replaceAll(run, `<run ${i + 1}>`);
    text = text.replace(/\d{4}-\d\d-\d\dT[\d:.]+Z/g, "<time>").replace(/\b\d+(\.\d+)? ?(ms|s)\b/g, "<duration>");
    // A page's element refs start with letters of their own each time.
    text = text.replace(/\b[a-z0-9]{4}(?=-\d+-e\d+\b)/g, "<tab>");
    out.push(`${tool}${result.isError ? " (error)" : ""}: ${text}`);
  }
  return out;
}
