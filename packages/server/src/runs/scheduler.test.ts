import { describe, expect, it } from "vitest";
import { lockSitesOf, type OpenBrowser, type ProfileRule, plan, type QueuedRun, type SchedulerInput } from "./scheduler.ts";

const now = new Date("2026-11-22T10:00:00.000Z");
let n = 0;
const queued = (profile: string, over: Partial<QueuedRun> = {}): QueuedRun => ({
  id: `r${++n}`,
  profile,
  sites: ["app.example.com"],
  priority: 0,
  started: false,
  createdAt: `2026-11-22T09:${String(10 + n).padStart(2, "0")}:00.000Z`,
  notBefore: null,
  ...over,
});
const run = (input: Partial<SchedulerInput>) =>
  plan({ queued: [], holding: [], browsers: [], maxBrowsers: 2, ruleOf: () => "one-per-site", now, ...input });
const started = (p: ReturnType<typeof plan>) => p.start.map((s) => s.run);

describe("the scheduler", () => {
  it("starts higher priority first, then runs that already started, then the oldest", () => {
    const a = queued("acct-a", { id: "old" });
    const b = queued("acct-b", { id: "high", priority: 5 });
    const c = queued("acct-c", { id: "woke", started: true });
    const d = queued("acct-d", { id: "low", priority: -10 });
    const p = run({ queued: [a, d, c, b], maxBrowsers: 3 });
    expect(started(p)).toEqual(["high", "woke", "old"]);
    expect(p.waiting.get("low")).toBe("no free browser (3 of 3 in use)");
  });

  it("waits for its start time", () => {
    const p = run({ queued: [queued("acct-a", { id: "later", notBefore: "2026-11-22T10:30:00.000Z" })] });
    expect(started(p)).toEqual([]);
    expect(p.waiting.get("later")).toBe("starts at 2026-11-22T10:30:00.000Z");
  });

  it("applies runs-per-profile against the runs holding the profile", () => {
    const holding = [{ id: "busy", profile: "acct-a", sites: ["app.example.com", "accounts.example.com"] }];
    const sameSite = queued("acct-a", { id: "same", sites: ["accounts.example.com"] });
    const otherSite = queued("acct-a", { id: "other", sites: ["images.example.net"] });
    const browsers: OpenBrowser[] = [{ profile: "acct-a", held: true, idleSince: null }];
    const rule = (r: ProfileRule) => run({ queued: [sameSite, otherSite], holding, browsers, ruleOf: () => r });
    expect(started(rule("one-per-site"))).toEqual(["other"]);
    expect(rule("one-per-site").waiting.get("same")).toBe("acct-a is busy with busy (one-per-site)");
    expect(started(rule("one-at-a-time"))).toEqual([]);
    expect(started(rule("unrestricted"))).toEqual(["same", "other"]);
  });

  it("counts runs it starts now as holders too", () => {
    const p = run({ queued: [queued("acct-a", { id: "first" }), queued("acct-a", { id: "second" })] });
    expect(started(p)).toEqual(["first"]);
    expect(p.waiting.get("second")).toMatch(/busy with first/);
  });

  it("shares an open browser without counting it again, and closes an idle one to make room", () => {
    const browsers: OpenBrowser[] = [
      { profile: "acct-a", held: true, idleSince: null },
      { profile: "acct-b", held: false, idleSince: "2026-11-22T09:00:00.000Z" },
    ];
    const p = run({
      queued: [queued("acct-a", { id: "shares", sites: ["images.example.net"] }), queued("acct-c", { id: "new" })],
      browsers,
    });
    expect(p.start).toEqual([
      { run: "shares", closeFirst: null },
      { run: "new", closeFirst: "acct-b" },
    ]);
  });

  it("never closes an idle browser that a waiting run will use", () => {
    const browsers: OpenBrowser[] = [
      { profile: "acct-a", held: false, idleSince: "2026-11-22T09:00:00.000Z" },
      { profile: "acct-b", held: true, idleSince: null },
    ];
    // "new" is older, but closing acct-a's idle browser for it would only make "reuse" wait.
    const p = run({ queued: [queued("acct-c", { id: "new" }), queued("acct-a", { id: "reuse" })], browsers });
    expect(p.start).toEqual([{ run: "reuse", closeFirst: null }]);
    expect(p.waiting.get("new")).toBe("no free browser (2 of 2 in use)");
  });

  it("treats an automation without sites as its own site", () => {
    expect(lockSitesOf("upload-listing", [])).toEqual(["automation:upload-listing"]);
    expect(lockSitesOf("x", ["https://App.Example.com/listings", "accounts.example.com"])).toEqual([
      "app.example.com",
      "accounts.example.com",
    ]);
  });
});
