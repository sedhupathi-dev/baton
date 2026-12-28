import { describe, expect, it } from "vitest";
import { ago, duration, exactTime, exactTimeWithZone, localDateTime, localTimeZone } from "./format.ts";

// Local times, so the tests don't depend on the machine's time zone.
const at = (y: number, mo: number, d: number, h: number, mi: number, s = 0) => new Date(y, mo - 1, d, h, mi, s);
const iso = (date: Date) => date.toISOString();

describe("ago", () => {
  const now = at(2026, 11, 27, 15, 0).getTime();
  it("is relative today", () => {
    expect(ago(iso(at(2026, 11, 27, 14, 59, 30)), now)).toBe("just now");
    expect(ago(iso(at(2026, 11, 27, 14, 55)), now)).toBe("5m ago");
    expect(ago(iso(at(2026, 11, 27, 12, 0)), now)).toBe("3h ago");
  });
  it("says yesterday, with the time", () => {
    const text = ago(iso(at(2026, 11, 26, 23, 10)), now);
    expect(text).toMatch(/^yesterday /);
    expect(text).toMatch(/23:10|11:10/);
  });
  it("stays relative under an hour across midnight", () => {
    expect(ago(iso(at(2026, 11, 26, 23, 50)), at(2026, 11, 27, 0, 10).getTime())).toBe("20m ago");
  });
  it("shows the date for older moments, and the year only when it's another year", () => {
    expect(ago(iso(at(2026, 11, 22, 15, 30)), now)).not.toContain("2026");
    expect(ago(iso(at(2026, 11, 22, 15, 30)), now)).toMatch(/22/);
    expect(ago(iso(at(2025, 12, 30, 9, 0)), now)).toContain("2025");
  });
  it("shows a dash when there's no moment", () => {
    expect(ago(null, now)).toBe("—");
  });
});

describe("exactTime", () => {
  it("has the weekday, the year and the seconds", () => {
    const text = exactTime(iso(at(2026, 11, 27, 7, 2, 14)));
    expect(text).toContain("2026");
    expect(text).toMatch(/02:14/);
    expect(text).toMatch(/Fri/);
  });
});

describe("duration", () => {
  const from = iso(at(2026, 11, 27, 10, 0));
  const plus = (s: number) => new Date(at(2026, 11, 27, 10, 0).getTime() + s * 1000).toISOString();
  it("is short", () => {
    expect(duration(from, plus(45))).toBe("45s");
    expect(duration(from, plus(12 * 60))).toBe("12m");
    expect(duration(from, plus(125 * 60))).toBe("2h 5m");
    expect(duration(from, plus(120 * 60))).toBe("2h");
    expect(duration(null, plus(1))).toBeNull();
  });
});

describe("local date helpers", () => {
  const sample = iso(at(2026, 11, 27, 7, 2, 14));
  it("formats localDateTime and handles null", () => {
    expect(localDateTime(null)).toBe("—");
    const text = localDateTime(sample);
    expect(text).toContain("2026");
    expect(text).toMatch(/7:02|07:02/);
  });
  it("formats exactTimeWithZone and localTimeZone", () => {
    expect(exactTimeWithZone(null)).toBe("—");
    const text = exactTimeWithZone(sample);
    expect(text).toContain("2026");
    expect(text).toMatch(/02:14/);
    expect(localTimeZone().length).toBeGreaterThan(0);
  });
});
