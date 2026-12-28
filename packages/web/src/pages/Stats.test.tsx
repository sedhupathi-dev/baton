// @vitest-environment jsdom
import type { Automation, AutomationsStats, RunDetail } from "@baton/shared";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { createMemoryHistory, createRootRoute, createRoute, createRouter, Outlet, RouterProvider } from "@tanstack/react-router";
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { api } from "../api.ts";
import { AutomationsPage } from "./AutomationsPage.tsx";
import { RunPage } from "./RunPage.tsx";

const NOW = "2026-12-20T10:00:00.000Z";

function renderRoute(initial: string) {
  const root = createRootRoute({ component: () => <Outlet /> });
  const automations = createRoute({ getParentRoute: () => root, path: "/automations", component: AutomationsPage });
  const runs = createRoute({ getParentRoute: () => root, path: "/runs", component: () => <div /> });
  const run = createRoute({
    getParentRoute: () => root,
    path: "/runs/$id",
    component: () => <RunPage id={initial.split("/").pop() ?? "r_1"} />,
  });
  const profile = createRoute({ getParentRoute: () => root, path: "/profiles/$name", component: () => <div /> });
  const live = createRoute({ getParentRoute: () => root, path: "/profiles/$name/live", component: () => <div /> });
  const router = createRouter({
    routeTree: root.addChildren([automations, runs, run, profile, live]),
    history: createMemoryHistory({ initialEntries: [initial] }),
  });
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(
    <QueryClientProvider client={client}>
      <RouterProvider router={router} />
    </QueryClientProvider>,
  );
}

function makeRun(overrides: Partial<RunDetail> = {}): RunDetail {
  return {
    id: "r_1",
    automation: "upload-listing",
    profile: "acct-a",
    status: "done",
    createdAt: NOW,
    startedAt: "2026-12-20T10:00:00.000Z",
    endedAt: "2026-12-20T10:05:12.000Z",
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
    result: null,
    unfinishedStep: null,
    solveCheck: null,
    files: [],
    stats: null,
    ...overrides,
  };
}

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe("RunPage statistics panel", () => {
  it("shows time breakdown, takeovers with sr-only durations, and total for a finished run", async () => {
    const run = makeRun({
      stats: {
        spans: [
          {
            kind: "running",
            startedAt: "2026-12-20T10:00:00.000Z",
            endedAt: "2026-12-20T10:01:42.000Z",
            name: null,
            via: null,
            outcome: null,
          },
          {
            kind: "waiting",
            startedAt: "2026-12-20T10:01:42.000Z",
            endedAt: "2026-12-20T10:02:27.000Z",
            name: null,
            via: null,
            outcome: null,
          },
          {
            kind: "controlled",
            startedAt: "2026-12-20T10:02:27.000Z",
            endedAt: "2026-12-20T10:04:42.000Z",
            name: "agent-1",
            via: "cli",
            outcome: "resumed",
          },
          {
            kind: "resting",
            startedAt: "2026-12-20T10:04:42.000Z",
            endedAt: "2026-12-20T10:05:12.000Z",
            name: null,
            via: null,
            outcome: null,
          },
        ],
        totals: { runningMs: 102_000, waitingMs: 45_000, controlledMs: 135_000, restingMs: 30_000 },
        counts: { stepsFinished: 2, stepsRetried: 0, pageCommands: { snapshot: 1 }, pageTextChars: 120 },
      },
    });
    vi.spyOn(api, "call").mockImplementation(async (name) => {
      if (name === "runs.get") return run as never;
      if (name === "runs.log") return { lines: [], next: 0, ended: true } as never;
      if (name === "automations.get")
        return { name: "upload-listing", path: "/a.ts", addedAt: NOW, loadedAt: NOW, info: null, error: null } as never;
      throw new Error(`unexpected ${name}`);
    });

    renderRoute("/runs/r_1");
    const panel = await screen.findByRole("region", { name: "Time and control" });
    expect(panel.textContent).toContain("5m 12s");
    expect(panel.textContent).toContain("5 minutes 12 seconds");
    expect(panel.textContent).toContain("1m 42s");
    expect(panel.textContent).toContain("1 minute 42 seconds");
    expect(panel.textContent).toContain("Agent");
    expect(panel.textContent).toContain("agent-1");
    expect(panel.textContent).toContain("CLI");
    expect(panel.textContent).toContain("resumed");
  });

  it("shows 'Not recorded for this run.' when stats is null, and 'Not started yet.' when queued", async () => {
    vi.spyOn(api, "call").mockImplementation(async (name) => {
      if (name === "runs.get") return makeRun({ stats: null }) as never;
      if (name === "runs.log") return { lines: [], next: 0, ended: true } as never;
      if (name === "automations.get")
        return { name: "upload-listing", path: "/a.ts", addedAt: NOW, loadedAt: NOW, info: null, error: null } as never;
      throw new Error(`unexpected ${name}`);
    });

    renderRoute("/runs/r_1");
    const panel = await screen.findByRole("region", { name: "Time and control" });
    expect(panel.textContent).toContain("Not recorded for this run.");

    cleanup();
    vi.spyOn(api, "call").mockImplementation(async (name) => {
      if (name === "runs.get")
        return makeRun({
          status: "queued",
          startedAt: null,
          endedAt: null,
          stats: {
            spans: [],
            totals: { runningMs: 0, waitingMs: 0, controlledMs: 0, restingMs: 0 },
            counts: { stepsFinished: 0, stepsRetried: 0, pageCommands: {}, pageTextChars: 0 },
          },
        }) as never;
      if (name === "runs.log") return { lines: [], next: 0, ended: false } as never;
      if (name === "automations.get")
        return { name: "upload-listing", path: "/a.ts", addedAt: NOW, loadedAt: NOW, info: null, error: null } as never;
      throw new Error(`unexpected ${name}`);
    });
    renderRoute("/runs/r_1");
    const queuedPanel = await screen.findByRole("region", { name: "Time and control" });
    expect(queuedPanel.textContent).toContain("Not started yet.");
  });
});

describe("AutomationsPage statistics strip", () => {
  const auto = (name: string): Automation => ({
    name,
    path: `/automations/${name}.ts`,
    addedAt: NOW,
    loadedAt: NOW,
    info: null,
    error: null,
  });

  it("renders finished summary, single-run 'took', 'Since' window, 'No finished runs yet', and 'Not recorded for older runs'", async () => {
    const statsRes: AutomationsStats = {
      days: 30,
      windowStart: "2026-11-20T10:00:00.000Z",
      retentionDays: 30,
      automations: [
        {
          automation: "upload-listing",
          since: "2026-12-12T10:00:00.000Z",
          limited: true,
          recorded: 18,
          unrecorded: 2,
          finished: 18,
          withoutHelp: 15,
          byPerson: 2,
          byAgent: 1,
          parked: 0,
          failed: 0,
          medianDurationMs: 100_000,
          waitingMs: 12_000,
        },
        {
          automation: "single-run",
          since: "2026-11-20T10:00:00.000Z",
          limited: false,
          recorded: 1,
          unrecorded: 0,
          finished: 1,
          withoutHelp: 1,
          byPerson: 0,
          byAgent: 0,
          parked: 0,
          failed: 0,
          medianDurationMs: 72_000,
          waitingMs: 0,
        },
        {
          automation: "no-runs",
          since: "2026-11-20T10:00:00.000Z",
          limited: false,
          recorded: 0,
          unrecorded: 0,
          finished: 0,
          withoutHelp: 0,
          byPerson: 0,
          byAgent: 0,
          parked: 0,
          failed: 0,
          medianDurationMs: null,
          waitingMs: 0,
        },
        {
          automation: "older-only",
          since: "2026-11-20T10:00:00.000Z",
          limited: false,
          recorded: 0,
          unrecorded: 4,
          finished: 0,
          withoutHelp: 0,
          byPerson: 0,
          byAgent: 0,
          parked: 0,
          failed: 0,
          medianDurationMs: null,
          waitingMs: 0,
        },
        {
          automation: "stuck-runs",
          since: "2026-11-20T10:00:00.000Z",
          limited: false,
          recorded: 3,
          unrecorded: 0,
          finished: 0,
          withoutHelp: 0,
          byPerson: 1,
          byAgent: 2,
          parked: 2,
          failed: 1,
          medianDurationMs: null,
          waitingMs: 5_000,
        },
      ],
    };
    vi.spyOn(api, "call").mockImplementation(async (name) => {
      if (name === "automations.list")
        return [auto("upload-listing"), auto("single-run"), auto("no-runs"), auto("older-only"), auto("stuck-runs")] as never;
      if (name === "stats.automations") return statsRes as never;
      throw new Error(`unexpected ${name}`);
    });

    renderRoute("/automations");
    const upload = await screen.findByRole("region", { name: "Automation upload-listing" });
    expect(upload.textContent).toContain("Since 12 Dec");
    expect(upload.textContent).toContain("18 finished");
    expect(upload.textContent).toContain("83% without help");
    expect(upload.textContent).toContain("2 by a person, 1 by an agent");
    expect(upload.textContent).toContain("median 1m 40s");

    const single = screen.getByRole("region", { name: "Automation single-run" });
    expect(single.textContent).toContain("took 1m 12s");

    const none = screen.getByRole("region", { name: "Automation no-runs" });
    expect(none.textContent).toContain("No finished runs yet");

    const older = screen.getByRole("region", { name: "Automation older-only" });
    expect(older.textContent).toContain("Not recorded for older runs");

    const stuck = screen.getByRole("region", { name: "Automation stuck-runs" });
    expect(stuck.textContent).toContain("0 finished");
    expect(stuck.textContent).toContain("1 by a person, 2 by an agent");
    expect(stuck.textContent).toContain("2 parked");
    expect(stuck.textContent).toContain("1 failed");
    expect(stuck.textContent).not.toContain("without help");
    expect(stuck.textContent).not.toContain("median");
  });
});
