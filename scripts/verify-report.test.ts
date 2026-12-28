import { describe, expect, it } from "vitest";
import { problemWith, readReport } from "./verify-report.ts";

const report = (...results: { fullName: string; status: string }[]) => ({
  testResults: [
    {
      status: results.some((r) => r.status === "failed") ? "failed" : "passed",
      assertionResults: results,
    },
  ],
});

describe("readReport", () => {
  it("counts all passed tests", () => {
    const counts = readReport(
      report({ fullName: "suite keeps working", status: "passed" }, { fullName: "suite keeps answering", status: "passed" }),
    );
    expect(counts).toEqual({ passed: 2, failed: 0, skipped: 0, skippedNames: [] });
    expect(problemWith(counts)).toBeNull();
  });

  it("counts one failed test and rejects the run", () => {
    const counts = readReport(
      report({ fullName: "suite keeps working", status: "passed" }, { fullName: "suite breaks", status: "failed" }),
    );
    expect(counts).toEqual({ passed: 1, failed: 1, skipped: 0, skippedNames: [] });
    expect(problemWith(counts)).toContain("1 test failed");
  });

  it("counts skipped, pending and todo tests as skipped, names the first few, and rejects the run", () => {
    const counts = readReport(
      report(
        { fullName: "suite a", status: "skipped" },
        { fullName: "suite b", status: "pending" },
        { fullName: "suite c", status: "todo" },
        { fullName: "suite d", status: "skipped" },
      ),
    );
    expect(counts).toEqual({
      passed: 0,
      failed: 0,
      skipped: 4,
      skippedNames: ["suite a", "suite b", "suite c", "suite d"],
    });
    const problem = problemWith(counts);
    expect(problem).toContain("4 tests skipped");
    expect(problem).toContain("suite a, suite b, suite c, and 1 more");
    expect(problem).toContain("Chrome or Xvfb");
  });

  it("rejects a report with no tests", () => {
    const counts = readReport({ testResults: [] });
    expect(counts).toEqual({ passed: 0, failed: 0, skipped: 0, skippedNames: [] });
    expect(problemWith(counts)).toContain("no tests");
  });

  it("rejects a file that failed without running a test", () => {
    const counts = readReport({ testResults: [{ status: "failed", assertionResults: [] }] });
    expect(counts.failed).toBe(1);
    expect(problemWith(counts)).toContain("failed");
  });

  it("throws when the input is not a report", () => {
    expect(() => readReport({ nope: true })).toThrow("not a vitest JSON report");
    expect(() => readReport(null)).toThrow("not a vitest JSON report");
    expect(() => readReport({ testResults: [{ assertionResults: [{ status: "passed" }] }] })).toThrow("not a vitest JSON report");
  });
});
