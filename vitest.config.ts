import { defineConfig } from "vitest/config";

// Polls wait for real browsers and a one-second CPU sample; vitest's default of one second is too short.
const expect = { poll: { timeout: 10_000 } };

// Fails a test that tries to leave this machine: see scripts/outside-guard.ts.
const setupFiles = ["./scripts/test-setup.ts"];

export default defineConfig({
  test: {
    projects: [
      {
        test: {
          name: "unit",
          include: ["packages/*/src/**/*.test.{ts,tsx}", "fixtures/*/src/**/*.test.ts", "scripts/**/*.test.ts"],
          expect,
          setupFiles,
        },
      },
      {
        // Real Chrome on Xvfb: one file at a time, so they don't compete for the machine.
        test: { name: "e2e", include: ["tests/**/*.test.ts"], fileParallelism: false, expect, setupFiles },
      },
    ],
  },
});
