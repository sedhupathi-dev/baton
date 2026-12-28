/**
 * Pure counting and formatting logic for the agent token benchmark (`pnpm bench:agent`).
 *
 * What IS counted:
 * - Fixed cost (`fixedChars`): server instructions string + JSON-serialized `tools/list` array.
 * - Written (`writtenChars`): `JSON.stringify({ name, arguments })` for each `tools/call` sent over stdio.
 * - Read (`readChars`): sum of `block.text.length` across all text content blocks in each `tools/call` result.
 * - Images (`images`): count of image content blocks, tracked separately and NOT added to text characters.
 *
 * What is NOT counted:
 * - JSON-RPC 2.0 framing (`jsonrpc`, `id`, `method`, `params`/`result` wrappers, content-block wrappers).
 * - User prompt, model reasoning/thinking, final assistant reply, and prompt caching.
 * - Base64 bytes of images (image blocks are counted separately as `images`).
 *
 * Totals:
 * - `once`: every character counted once (`fixed + written + read`).
 * - `resent`: chat-style total without prompt caching — before each call the model reads `fixed` plus all
 *   prior calls (`written + read`) and outputs the next call (`written`), plus one final turn reading
 *   `fixed` plus all calls to produce the final answer.
 * - Token numbers are always estimates: `Math.round(chars / 4)`.
 */

export const CHARS_PER_TOKEN = 4;

export type ScenarioId = "click-full" | "click-short" | "automation" | "automation-surprise";

export type FixedCost = {
  instructionsChars: number;
  toolsChars: number;
  fixedChars: number;
};

export type ToolCallRecord = {
  name: string;
  writtenChars: number;
  readChars: number;
  images: number;
  isError: boolean;
};

export type ConversationSummary = {
  calls: number;
  fixedChars: number;
  writtenChars: number;
  readChars: number;
  images: number;
  /** Every character counted one time: `fixed + written + read`. */
  onceChars: number;
  /** Chat-style total when every turn resends the conversation so far (without prompt caching). */
  resentChars: number;
  /** Estimated tokens (`Math.round(onceChars / 4)`). */
  onceTokensEst: number;
  /** Estimated tokens (`Math.round(resentChars / 4)`). */
  resentTokensEst: number;
};

export type ServerStatsCrossCheck = {
  runId: string;
  sentPageCommands: number;
  pageCommandsTotal: number;
  pageTextChars: number;
  /** True when server stats match sent page command count and MCP read chars cover server page text chars. */
  consistent: boolean;
};

export type ScenarioResult = {
  scenario: ScenarioId;
  label: string;
  entries: number;
  durationMs: number;
  summary: ConversationSummary;
  serverStats: ServerStatsCrossCheck | null;
};

/** Estimates tokens from character count using the fixed `characters / 4` rule. */
export function estimateTokens(chars: number): number {
  return Math.round(chars / CHARS_PER_TOKEN);
}

/** Measures the one-time MCP tool list and server instructions cost. */
export function measureFixed(instructions: string, tools: readonly unknown[]): FixedCost {
  const instructionsChars = instructions.length;
  const toolsChars = JSON.stringify(tools).length;
  return { instructionsChars, toolsChars, fixedChars: instructionsChars + toolsChars };
}

/** Measures the characters an agent writes for one `tools/call` payload (`name` + `arguments`). */
export function measureCallArgs(name: string, args?: Record<string, unknown>): number {
  return JSON.stringify({ name, arguments: args ?? {} }).length;
}

/** Measures the text characters and image count returned by one `tools/call` result. */
export function measureCallResult(result: {
  content?: ReadonlyArray<{ type: string; text?: string | undefined }> | undefined;
  isError?: boolean | undefined;
}): { readChars: number; images: number; isError: boolean } {
  let readChars = 0;
  let images = 0;
  for (const block of result.content ?? []) {
    if (block.type === "text" && typeof block.text === "string") {
      readChars += block.text.length;
    } else if (block.type === "image") {
      images += 1;
    }
  }
  return { readChars, images, isError: result.isError === true };
}

/** Summarizes a sequence of tool calls into both `once` and `resent` totals and token estimates. */
export function summarizeConversation(
  fixedChars: number,
  calls: readonly Pick<ToolCallRecord, "writtenChars" | "readChars" | "images">[],
): ConversationSummary {
  let writtenChars = 0;
  let readChars = 0;
  let images = 0;
  let contextChars = fixedChars;
  let resentChars = 0;

  for (const call of calls) {
    // Turn deciding this tool call: reads full context so far, writes the tool call arguments.
    resentChars += contextChars + call.writtenChars;
    writtenChars += call.writtenChars;
    readChars += call.readChars;
    images += call.images;
    contextChars += call.writtenChars + call.readChars;
  }

  // Final turn: model reads full context including the last tool answer to produce its reply.
  resentChars += contextChars;

  const onceChars = fixedChars + writtenChars + readChars;
  return {
    calls: calls.length,
    fixedChars,
    writtenChars,
    readChars,
    images,
    onceChars,
    resentChars,
    onceTokensEst: estimateTokens(onceChars),
    resentTokensEst: estimateTokens(resentChars),
  };
}

/** Compares a scenario's measured MCP traffic with Baton's server-recorded `run.stats`. */
export function crossCheckServerStats(
  runId: string,
  readChars: number,
  sentPageCommands: number,
  stats: { counts: { pageCommands: Record<string, number>; pageTextChars: number } } | null | undefined,
): ServerStatsCrossCheck | null {
  if (!stats) return null;
  const pageCommandsTotal = Object.values(stats.counts.pageCommands).reduce((sum, n) => sum + n, 0);
  const pageTextChars = stats.counts.pageTextChars;
  return {
    runId,
    sentPageCommands,
    pageCommandsTotal,
    pageTextChars,
    consistent: pageCommandsTotal === sentPageCommands && readChars >= pageTextChars,
  };
}

/** Formats an integer with US thousands separators for readable tables. */
export function formatInt(n: number): string {
  return n.toLocaleString("en-US");
}

/** Formats a character count with its estimated token count (`chars (~N tok)`). */
function formatCharsAndTokens(chars: number, tokensEst: number): string {
  return `${formatInt(chars)} (~${formatInt(tokensEst)} tok)`;
}

/** Formats scenario results as a GitHub-Flavored Markdown table. */
export function formatMarkdownTable(results: readonly ScenarioResult[]): string {
  const headers = [
    "Entries",
    "Scenario",
    "Calls",
    "Written (chars)",
    "Read (chars)",
    "Once (chars, ~est. tok)",
    "Resent (chars, ~est. tok)",
  ];
  const rows = results.map((r) => [
    String(r.entries),
    r.label,
    formatInt(r.summary.calls),
    formatInt(r.summary.writtenChars),
    formatInt(r.summary.readChars),
    formatCharsAndTokens(r.summary.onceChars, r.summary.onceTokensEst),
    formatCharsAndTokens(r.summary.resentChars, r.summary.resentTokensEst),
  ]);
  const align = ["---:", "---", "---:", "---:", "---:", "---:", "---:"];
  return [`| ${headers.join(" | ")} |`, `| ${align.join(" | ")} |`, ...rows.map((row) => `| ${row.join(" | ")} |`)].join("\n");
}

/** Formats scenario results as a plain aligned table for terminal output. */
export function formatTerminalTable(results: readonly ScenarioResult[], fixed: FixedCost): string {
  const headers = ["N", "Scenario", "Calls", "Write", "Read", "Once (chars / ~tok)", "Resent (chars / ~tok)", "Server page"];
  const rows = results.map((r) => [
    String(r.entries),
    r.label,
    formatInt(r.summary.calls),
    formatInt(r.summary.writtenChars),
    formatInt(r.summary.readChars),
    `${formatInt(r.summary.onceChars)} / ~${formatInt(r.summary.onceTokensEst)}`,
    `${formatInt(r.summary.resentChars)} / ~${formatInt(r.summary.resentTokensEst)}`,
    r.serverStats
      ? `${formatInt(r.serverStats.pageTextChars)} ch (${r.serverStats.pageCommandsTotal} cmd${r.serverStats.consistent ? "" : " MISMATCH"})`
      : "-",
  ]);

  const widths = headers.map((h, i) => Math.max(h.length, ...rows.map((row) => (row[i] ?? "").length)));
  const rightAlign = new Set([0, 2, 3, 4, 5, 6, 7]);
  const fmt = (row: string[]) =>
    row.map((cell, i) => (rightAlign.has(i) ? cell.padStart(widths[i] ?? 0) : cell.padEnd(widths[i] ?? 0))).join("  ");

  const lines = [
    `Fixed cost (counted in Once & Resent): ${formatInt(fixed.fixedChars)} chars (~${formatInt(estimateTokens(fixed.fixedChars))} est. tok) = ${formatInt(fixed.instructionsChars)} instructions + ${formatInt(fixed.toolsChars)} tool list`,
    "",
    fmt(headers),
    widths.map((w) => "-".repeat(w)).join("  "),
    ...rows.map(fmt),
    "",
    "Assumptions:",
    "- Token counts are estimates (characters / 4, rounded). Characters are the measured fact.",
    "- Counted: server instructions, tool list JSON, tool call name + arguments JSON, and text content blocks in tool answers.",
    "- Not counted: JSON-RPC envelope, image base64 bytes (images counted separately), user prompt, model thinking, or prompt caching.",
    "- Resent assumes a chat-style agent that resends fixed context + all prior tool calls and answers on every turn, plus one final turn after the last answer.",
  ];
  return lines.join("\n");
}
