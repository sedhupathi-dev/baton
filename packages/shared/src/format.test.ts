import { describe, expect, it } from "vitest";
import { formatBytes, formatDurationMs, formatDurationMsLong, percentOf } from "./format.ts";

describe("formatBytes", () => {
  it("formats zero, bytes, and steps of 1024", () => {
    expect([0, 1, 999, 1000, 1024, 9.5 * 1024, 10 * 1024, 90 * 1024 ** 2, 3 * 1024 ** 3].map(formatBytes)).toEqual([
      "0 B",
      "1 B",
      "999 B",
      "1.0 KB",
      "1.0 KB",
      "9.5 KB",
      "10 KB",
      "90 MB",
      "3.0 GB",
    ]);
  });

  it("formats very large sizes cleanly", () => {
    expect(formatBytes(1.5 * 1024 ** 4)).toBe("1.5 TB");
    expect(formatBytes(12 * 1024 ** 4)).toBe("12 TB");
    expect(formatBytes(2.4 * 1024 ** 5)).toBe("2.4 PB");
  });

  it("clamps negative values to zero", () => {
    expect(formatBytes(-512)).toBe("0 B");
  });
});

describe("formatDurationMs", () => {
  it("formats zero, sub-second, seconds, minutes, and hours", () => {
    expect([0, 1, 999, 1000, 42_000, 60_000, 135_000, 300_000, 3_600_000, 4_320_000, 7_200_000].map(formatDurationMs)).toEqual([
      "0s",
      "<1s",
      "<1s",
      "1s",
      "42s",
      "1m",
      "2m 15s",
      "5m",
      "1h",
      "1h 12m",
      "2h",
    ]);
  });

  it("formats full words for screen readers", () => {
    expect([0, 500, 1000, 42_000, 60_000, 61_000, 135_000, 3_600_000, 3_660_000, 7_200_000].map(formatDurationMsLong)).toEqual([
      "0 seconds",
      "less than 1 second",
      "1 second",
      "42 seconds",
      "1 minute",
      "1 minute 1 second",
      "2 minutes 15 seconds",
      "1 hour",
      "1 hour 1 minute",
      "2 hours",
    ]);
  });
});

describe("percentOf", () => {
  it("shows 0 only for none and 100 only for all", () => {
    expect(percentOf(0, 200)).toBe(0);
    expect(percentOf(1, 300)).toBe(1);
    expect(percentOf(15, 18)).toBe(83);
    expect(percentOf(199, 200)).toBe(99);
    expect(percentOf(200, 200)).toBe(100);
    expect(percentOf(0, 0)).toBe(0);
  });
});
