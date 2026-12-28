import { z } from "zod";

export type TestCounts = { passed: number; failed: number; skipped: number; skippedNames: string[] };

const reportSchema = z.object({
  testResults: z.array(
    z.object({
      status: z.string().optional(),
      assertionResults: z.array(
        z.object({
          fullName: z.string(),
          status: z.string(),
        }),
      ),
    }),
  ),
});

/** Counts from vitest's JSON report. Skipped, pending and todo tests all count as skipped. */
export function readReport(json: unknown): TestCounts {
  const parsed = reportSchema.safeParse(json);
  if (!parsed.success) throw new Error("not a vitest JSON report");

  const counts: TestCounts = { passed: 0, failed: 0, skipped: 0, skippedNames: [] };
  for (const file of parsed.data.testResults) {
    let fileFailed = 0;
    for (const test of file.assertionResults) {
      if (test.status === "passed") {
        counts.passed++;
      } else if (test.status === "failed") {
        counts.failed++;
        fileFailed++;
      } else if (test.status === "skipped" || test.status === "pending" || test.status === "todo") {
        counts.skipped++;
        counts.skippedNames.push(test.fullName);
      } else {
        counts.failed++;
        fileFailed++;
      }
    }
    if (file.status === "failed" && fileFailed === 0) counts.failed++;
  }
  return counts;
}

/** Why a finished test run can't be accepted (failed, skipped, or no tests at all), or null when it can. */
export function problemWith(counts: TestCounts): string | null {
  const problems: string[] = [];
  if (counts.failed > 0) problems.push(`${counts.failed} test${counts.failed === 1 ? "" : "s"} failed`);
  if (counts.skipped > 0) {
    const shown = counts.skippedNames.slice(0, 3);
    const more = counts.skippedNames.length > shown.length ? `, and ${counts.skippedNames.length - shown.length} more` : "";
    const names = shown.length > 0 ? `: ${shown.join(", ")}${more}` : "";
    problems.push(`${counts.skipped} test${counts.skipped === 1 ? "" : "s"} skipped${names}; the usual reason is a missing Chrome or Xvfb`);
  }
  if (counts.passed === 0 && counts.failed === 0 && counts.skipped === 0) problems.push("no tests ran");
  return problems.length > 0 ? problems.join("; ") : null;
}
