import { describe, expect, it } from "vitest";
import {
  crossCheckServerStats,
  estimateTokens,
  formatMarkdownTable,
  formatTerminalTable,
  measureCallArgs,
  measureCallResult,
  measureFixed,
  type ScenarioResult,
  summarizeConversation,
} from "./bench-count.ts";

describe("bench-count", () => {
  it("estimates tokens as rounded characters / 4", () => {
    expect(estimateTokens(0)).toBe(0);
    expect(estimateTokens(400)).toBe(100);
    expect(estimateTokens(402)).toBe(101);
    expect(estimateTokens(401)).toBe(100);
  });

  it("measures fixed cost, call arguments, and call results (excluding image base64 from text chars)", () => {
    const fixed = measureFixed("Use tools carefully.", [{ name: "a" }, { name: "b" }]);
    expect(fixed.instructionsChars).toBe("Use tools carefully.".length);
    expect(fixed.toolsChars).toBe('[{"name":"a"},{"name":"b"}]'.length);
    expect(fixed.fixedChars).toBe(fixed.instructionsChars + fixed.toolsChars);

    expect(measureCallArgs("page_snapshot", { run: "r1", view: "usable" })).toBe(
      '{"name":"page_snapshot","arguments":{"run":"r1","view":"usable"}}'.length,
    );
    expect(measureCallArgs("profiles_list")).toBe('{"name":"profiles_list","arguments":{}}'.length);

    const res = measureCallResult({
      content: [{ type: "text", text: "Screenshot of Demo" }, { type: "image" }, { type: "text", text: " (extra)" }],
      isError: false,
    });
    expect(res).toEqual({
      readChars: "Screenshot of Demo".length + " (extra)".length,
      images: 1,
      isError: false,
    });
  });

  it("computes once and resent totals for a made-up multi-turn conversation", () => {
    // Fixed = 100
    // Call 1: write 20, read 50
    // Call 2: write 30, read 80
    // Call 3: write 10, read 40
    //
    // Turn 1: 100 + 20 = 120
    // Turn 2: (100 + 20 + 50) + 30 = 200
    // Turn 3: (170 + 30 + 80) + 10 = 290
    // Final:  280 + 10 + 40 = 330
    // Resent = 120 + 200 + 290 + 330 = 940
    // Once   = 100 + (20 + 30 + 10) + (50 + 80 + 40) = 330
    const summary = summarizeConversation(100, [
      { writtenChars: 20, readChars: 50, images: 0 },
      { writtenChars: 30, readChars: 80, images: 1 },
      { writtenChars: 10, readChars: 40, images: 0 },
    ]);

    expect(summary).toEqual({
      calls: 3,
      fixedChars: 100,
      writtenChars: 60,
      readChars: 170,
      images: 1,
      onceChars: 330,
      resentChars: 940,
      onceTokensEst: 83,
      resentTokensEst: 235,
    });
  });

  it("handles zero-call and single-call conversations", () => {
    expect(summarizeConversation(200, [])).toEqual({
      calls: 0,
      fixedChars: 200,
      writtenChars: 0,
      readChars: 0,
      images: 0,
      onceChars: 200,
      resentChars: 200,
      onceTokensEst: 50,
      resentTokensEst: 50,
    });

    // Single call: turn 1 = 200 + 40 = 240, final = 200 + 40 + 60 = 300 -> resent = 540
    expect(summarizeConversation(200, [{ writtenChars: 40, readChars: 60, images: 0 }])).toEqual({
      calls: 1,
      fixedChars: 200,
      writtenChars: 40,
      readChars: 60,
      images: 0,
      onceChars: 300,
      resentChars: 540,
      onceTokensEst: 75,
      resentTokensEst: 135,
    });
  });

  it("cross-checks server stats against measured read characters and sent page commands", () => {
    expect(crossCheckServerStats("r1", 500, 6, null)).toBeNull();
    expect(
      crossCheckServerStats("r1", 500, 6, {
        counts: { pageCommands: { snapshot: 2, fill: 3, click: 1 }, pageTextChars: 420 },
      }),
    ).toEqual({
      runId: "r1",
      sentPageCommands: 6,
      pageCommandsTotal: 6,
      pageTextChars: 420,
      consistent: true,
    });
    // Fails when readChars < pageTextChars.
    expect(
      crossCheckServerStats("r1", 300, 1, {
        counts: { pageCommands: { snapshot: 1 }, pageTextChars: 350 },
      }),
    ).toEqual({
      runId: "r1",
      sentPageCommands: 1,
      pageCommandsTotal: 1,
      pageTextChars: 350,
      consistent: false,
    });
    // Fails when sent page commands do not match server-counted page commands.
    expect(
      crossCheckServerStats("r1", 500, 5, {
        counts: { pageCommands: { snapshot: 2, fill: 3, click: 1 }, pageTextChars: 420 },
      }),
    ).toEqual({
      runId: "r1",
      sentPageCommands: 5,
      pageCommandsTotal: 6,
      pageTextChars: 420,
      consistent: false,
    });
  });

  it("formats markdown and terminal tables with token estimate labels", () => {
    const fixed = { instructionsChars: 100, toolsChars: 300, fixedChars: 400 };
    const rows: ScenarioResult[] = [
      {
        scenario: "automation",
        label: "Automation",
        entries: 1,
        durationMs: 1200,
        summary: summarizeConversation(400, [{ writtenChars: 80, readChars: 120, images: 0 }]),
        serverStats: { runId: "r1", sentPageCommands: 0, pageCommandsTotal: 0, pageTextChars: 0, consistent: true },
      },
    ];
    const md = formatMarkdownTable(rows);
    expect(md).toContain("| Entries | Scenario | Calls |");
    expect(md).toContain("| 1 | Automation | 1 | 80 | 120 | 600 (~150 tok) | 1,080 (~270 tok) |");

    const term = formatTerminalTable(rows, fixed);
    expect(term).toContain("Fixed cost");
    expect(term).toContain("characters / 4");
    expect(term).toContain("Automation");
  });
});
