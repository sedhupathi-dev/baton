import { describe, expect, it } from "vitest";
import { formatBytes } from "../output.ts";
import { describeDisk, describeDisplay, describeRuns } from "./account.ts";

const none = { queued: 0, running: 0, resting: 0, needsTakeover: 0, nextStartAt: null };
const now = new Date("2026-11-22T10:00:00.000Z");

describe("describeRuns", () => {
  it("says so when nothing is under way", () => {
    expect(describeRuns(none, now)).toBe("none under way");
  });

  it("lists the statuses that have runs, and when the next one is due", () => {
    expect(describeRuns({ ...none, running: 1, needsTakeover: 2, nextStartAt: null }, now)).toBe("1 running · 2 waiting for a takeover");
    expect(describeRuns({ ...none, queued: 3, nextStartAt: "2026-11-22T09:59:00.000Z" }, now)).toBe("3 queued (due now)");
    expect(describeRuns({ ...none, resting: 1, nextStartAt: "2026-11-22T11:00:00.000Z" }, now)).toMatch(
      /^1 resting \(next \d{4}-\d\d-\d\d \d\d:\d\d\)$/,
    );
  });
});

describe("describeDisk", () => {
  const parts = { profiles: 0, runs: 0, uploads: 0, downloads: 0, trash: 0, database: 0, backups: 0, other: 0 };
  const at = now.toISOString();

  it("writes sizes in steps of 1024", () => {
    expect([0, 999, 1000, 9.5 * 1024, 90 * 1024 ** 2, 3 * 1024 ** 3].map(formatBytes)).toEqual([
      "0 B",
      "999 B",
      "1.0 KB",
      "9.5 KB",
      "90 MB",
      "3.0 GB",
    ]);
  });

  it("counts a large `other` among the rest, and leaves out empty parts", () => {
    const disk = { at, parts: { ...parts, profiles: 2048, other: 4096 }, total: 6144, free: 1024 };
    expect(describeDisk(disk)).toBe("6.0 KB used (profiles 2.0 KB, other 4.0 KB), 1.0 KB free");
    expect(describeDisk({ at, parts, total: 0, free: 1024 })).toBe("0 B used, 1.0 KB free");
  });
});

describe("describeDisplay", () => {
  const info = { auto: "xvfb" as const, available: { xvfb: true, window: false, headless: true } };

  it("prints auto with its resolved mode and explicit modes", () => {
    expect(describeDisplay(info, "auto")).toBe("auto (virtual screen (xvfb))");
    expect(describeDisplay(info, "headless")).toBe("headless");
    expect(describeDisplay(info, "window")).toBe("normal window, unavailable");
    expect(describeDisplay({ auto: "xvfb", available: { xvfb: false, window: false, headless: true } }, "auto")).toBe(
      "auto (virtual screen (xvfb), unavailable)",
    );
  });
});
