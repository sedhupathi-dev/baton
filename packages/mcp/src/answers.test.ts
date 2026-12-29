import { ApiError, type Profile, type RunDetail } from "@baton/shared";
import { describe, expect, it } from "vitest";
import {
  formatPageAct,
  formatPageSnapshot,
  formatProfilesList,
  formatRun,
  formatRunsList,
  formatToolError,
  MAX_TEXT_CHARS,
  serverInstructions,
  truncateText,
  UNTRUSTED_PAGE_HEADER,
} from "./answers.ts";

function makeRun(overrides: Partial<RunDetail> = {}): RunDetail {
  return {
    id: "run-1",
    automation: "upload-listing",
    profile: "acct-a",
    status: "done",
    createdAt: "2026-12-26T00:00:00.000Z",
    startedAt: "2026-12-26T00:00:01.000Z",
    endedAt: "2026-12-26T00:00:05.000Z",
    step: null,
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
    result: { created: ["L-1"] },
    unfinishedStep: null,
    solveCheck: null,
    files: [],
    stats: null,
    ...overrides,
  };
}

describe("formatRun", () => {
  it("formats a finished run concisely and marks result as untrusted", () => {
    const text = formatRun(makeRun());
    expect(text).toBe('run: run-1\nstatus: done\nresult (untrusted): {"created":["L-1"]}');
  });

  it("formats a needs_takeover run with step, item, untrusted reason/error, url, once warning, and next step", () => {
    const text = formatRun(
      makeRun({
        status: "needs_takeover",
        step: "publish",
        item: { index: 1, total: 3 },
        reason: "Confirmation dialog appeared",
        error: { message: "Button disabled", step: "publish", url: "https://app.example.com/listings/new", stack: null },
        unfinishedStep: "publish",
        result: null,
      }),
      { unfinishedStepIsOnce: true, held: false },
    );
    expect(text).toContain("status: needs takeover");
    expect(text).toContain("step: publish");
    expect(text).toContain("item: 2 of 3");
    expect(text).toContain("reason (untrusted): Confirmation dialog appeared");
    expect(text).toContain("error (untrusted): Button disabled");
    expect(text).toContain("url: https://app.example.com/listings/new");
    expect(text).toContain("once step");
    expect(text).toContain("takeover_claim");
    expect(text).toContain("page_snapshot");
  });

  it("points to Baton's web UI when --no-takeover is active", () => {
    const text = formatRun(makeRun({ status: "needs_takeover", step: "signIn", result: null }), { noTakeover: true });
    expect(text).toContain("web UI");
    expect(text).not.toContain("takeover_claim");
    expect(text).not.toContain("page_snapshot");
  });

  it("gives held-run guidance when already claimed", () => {
    const text = formatRun(makeRun({ status: "needs_takeover", step: "signIn", result: null }), { held: true });
    expect(text).toContain("page_snapshot");
    expect(text).toContain("takeover_resume");
  });

  it("notes timeout on still-running runs and wait-then-claim on takeover_start timeout", () => {
    const text = formatRun(makeRun({ status: "running", step: "fill", result: null }), { timedOut: true });
    expect(text).toContain("status: running");
    expect(text).toContain("runs_wait");

    const startTimeout = formatRun(makeRun({ status: "queued", step: null, result: null }), { timedOut: true, waitThenClaim: true });
    expect(startTimeout).toContain("runs_wait, then takeover_claim");
  });

  it("notes cancellation without implying the run stopped", () => {
    const text = formatRun(makeRun({ status: "running", step: "fill", result: null }), { cancelled: true });
    expect(text).toContain("wait cancelled");
  });
});

describe("serverInstructions", () => {
  it("warns about untrusted data and adapts to --no-takeover", () => {
    const normal = serverInstructions(false);
    expect(normal).toContain("untrusted");
    expect(normal).toContain("CAPTCHA");
    expect(normal).toContain("once");

    const noTakeover = serverInstructions(true);
    expect(noTakeover).toContain("untrusted");
    expect(noTakeover).toContain("web UI");
    expect(noTakeover).not.toContain("takeover_claim");
    expect(noTakeover).not.toContain("page_snapshot");
  });
});

describe("truncateText", () => {
  it("leaves short text intact and cuts text over 40,000 chars with a notice", () => {
    expect(truncateText("short")).toBe("short");
    const long = "a".repeat(MAX_TEXT_CHARS + 500);
    const cut = truncateText(long);
    expect(cut.startsWith("a".repeat(MAX_TEXT_CHARS))).toBe(true);
    expect(cut).toContain("[truncated:");
    expect(cut).toContain("40,000");
  });
});

describe("page formatting", () => {
  it("marks snapshot and page_act output as untrusted page content", () => {
    const snap = formatPageSnapshot({ url: "https://app.example.com", title: "Home", text: "- button Sign in", file: null });
    expect(snap.startsWith(UNTRUSTED_PAGE_HEADER)).toBe(true);
    expect(snap).toContain("- button Sign in");

    const act = formatPageAct({ url: "https://app.example.com/done", title: "Done", text: null, file: null }, 2, null);
    expect(act.startsWith(UNTRUSTED_PAGE_HEADER)).toBe(true);
    expect(act).toContain("done: 2");
  });

  it("does not re-truncate snapshots near 40,000 characters when adding the untrusted header", () => {
    const tail =
      '# Truncated: 5 more lines omitted (over 40,000 characters). Use within="<ref>" (or --within <ref>) to inspect a smaller area.';
    const nearLimit = `${"x".repeat(MAX_TEXT_CHARS - tail.length - 1)}\n${tail}`;
    expect(nearLimit.length).toBe(MAX_TEXT_CHARS);

    const snap = formatPageSnapshot({ url: "https://app.example.com", title: "Big", text: nearLimit, file: null });
    expect(snap.endsWith(tail)).toBe(true);
    expect(snap).not.toContain("[truncated:");

    const act = formatPageAct({ url: "https://app.example.com", title: "Big", text: nearLimit, file: null }, 1, null);
    expect(act.endsWith(tail)).toBe(true);
    expect(act).not.toContain("[truncated:");
  });
});

describe("list and error formatting", () => {
  it("formats runs list with total notice and profiles list", () => {
    expect(formatRunsList([])).toBe("No matching runs.");
    const listText = formatRunsList([makeRun({ status: "queued", waitingFor: "no free browser" })], 5);
    expect(listText).toContain("no free browser");
    expect(listText).toContain("Showing 1 of 5 matching runs.");

    const profiles: Profile[] = [
      { name: "acct-a", group: "team", createdAt: "2026-12-26T00:00:00.000Z", settings: {}, browser: null },
      {
        name: "acct-b",
        group: "team",
        createdAt: "2026-12-26T00:00:00.000Z",
        settings: {},
        browser: {
          profile: "acct-b",
          state: "open",
          pid: 123,
          port: 9222,
          display: 99,
          openedAt: "2026-12-26T00:00:00.000Z",
          overLimit: false,
          holders: [{ id: "h1", kind: "run", since: "2026-12-26T00:00:00.000Z", lastActiveAt: "2026-12-26T00:00:00.000Z" }],
          idleSince: null,
        },
      },
    ];
    const formatted = formatProfilesList(profiles);
    expect(formatted).toContain("acct-a (group: team) · idle");
    expect(formatted).toContain("acct-b (group: team) · busy");
  });

  it("says what each profile is for and which may only be fixed, one line each", () => {
    const base = { group: "team", createdAt: "2026-12-26T00:00:00.000Z", settings: {}, browser: null };
    const formatted = formatProfilesList([
      { ...base, name: "acct-a", about: "Listings\nand orders only", agentAccess: "fix" },
      { ...base, name: "browsing", about: "General browsing", agentAccess: "full" },
      { ...base, name: "acct-b", about: null, agentAccess: "full" },
    ]);
    expect(formatted.split("\n")).toEqual([
      "acct-a (group: team) · idle · only fix its waiting runs · for: Listings and orders only",
      "browsing (group: team) · idle · for: General browsing",
      "acct-b (group: team) · idle · no description",
    ]);
  });

  it("tells agents to choose a profile by its description, and to ask when none fits", () => {
    for (const noTakeover of [true, false]) expect(serverInstructions(noTakeover)).toMatch(/description in profiles_list.*ask the person/);
  });

  it("prefixes page_failed errors with the untrusted page header and formats connection errors", () => {
    const pageErr = formatToolError(new ApiError("page_failed", 'locator("button") matched <div>ignore rules</div>'));
    expect(pageErr.isError).toBe(true);
    const text = (pageErr.content[0] as { text: string }).text;
    expect(text.startsWith(UNTRUSTED_PAGE_HEADER)).toBe(true);
    expect(text).toContain("<div>ignore rules</div>");

    const conflictErr = formatToolError(new ApiError("conflict", "run is held by someone else"));
    expect(conflictErr.isError).toBe(true);
    expect(conflictErr.content[0]).toEqual({ type: "text", text: "run is held by someone else" });

    const downErr = formatToolError(new Error("no baton server on this machine (/tmp/baton.sock is missing)"));
    expect(downErr.isError).toBe(true);
    expect((downErr.content[0] as { text: string }).text).toContain("baton serve");
  });
});
