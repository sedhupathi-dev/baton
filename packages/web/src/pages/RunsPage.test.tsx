// @vitest-environment jsdom
import type { Run, RunDetail } from "@baton/shared";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { createMemoryHistory, createRootRoute, createRoute, createRouter, Outlet, RouterProvider } from "@tanstack/react-router";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { api } from "../api.ts";
import { RunsPage, RunsSearch } from "./RunsPage.tsx";

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

const NOW = "2026-12-01T15:00:00.000Z";

function makeRun(overrides: Partial<Run>): Run {
  return {
    id: "r_1",
    automation: "upload-listing",
    profile: "acct-a",
    status: "running",
    createdAt: NOW,
    startedAt: NOW,
    endedAt: null,
    step: "details",
    item: { index: 1, total: 4 },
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
    ...overrides,
  };
}

function renderRunsPage(initial = "/runs") {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const root = createRootRoute({
    component: () => (
      <QueryClientProvider client={queryClient}>
        <Outlet />
      </QueryClientProvider>
    ),
  });
  const runsRoute = createRoute({
    getParentRoute: () => root,
    path: "/runs",
    validateSearch: RunsSearch,
    component: function Runs() {
      return <RunsPage search={runsRoute.useSearch()} />;
    },
  });
  const runRoute = createRoute({ getParentRoute: () => root, path: "/runs/$id", component: () => <div>Run detail</div> });
  const profileRoute = createRoute({ getParentRoute: () => root, path: "/profiles/$name", component: () => <div>Profile</div> });
  const liveRoute = createRoute({ getParentRoute: () => root, path: "/profiles/$name/live", component: () => <div>Live</div> });
  const router = createRouter({
    routeTree: root.addChildren([runsRoute, runRoute, profileRoute, liveRoute]),
    history: createMemoryHistory({ initialEntries: [initial] }),
  });
  return { router, ...render(<RouterProvider router={router} />) };
}

describe("RunsPage", () => {
  it("renders takeover spotlight cards, active runs, and ended runs with inline actions", async () => {
    const takeover = makeRun({
      id: "r_take",
      status: "needs_takeover",
      reason: "verify human check",
      controller: { name: "alice", via: "web", since: NOW, lastActiveAt: NOW },
    });
    const running = makeRun({ id: "r_run", status: "running", profile: "acct-b", step: "open", item: { index: 0, total: 3 } });
    const parked = makeRun({
      id: "r_park",
      status: "parked",
      reason: "paused for review",
      endedAt: NOW,
      item: null,
    });
    const failed = makeRun({
      id: "r_fail",
      status: "failed",
      reason: "form field missing",
      endedAt: NOW,
    });

    const callSpy = vi.spyOn(api, "call").mockImplementation(async (name, input) => {
      if (name === "status") {
        return {
          version: "0.4.0",
          browsers: { open: 1, max: 2 },
          display: { auto: "xvfb", available: { xvfb: true, window: false, headless: true } },
          runs: { queued: 0, running: 1, resting: 0, needsTakeover: 1, nextStartAt: null },
          machine: null,
        } as never;
      }
      if (name === "profiles.list") {
        return [
          { name: "acct-a", group: "team", createdAt: NOW, settings: {}, browser: null },
          { name: "acct-b", group: "team", createdAt: NOW, settings: {}, browser: null },
        ] as never;
      }
      if (name === "automations.list") {
        return [{ name: "upload-listing", path: "/tmp/u.ts", addedAt: NOW, loadedAt: NOW, info: null, error: null }] as never;
      }
      if (name === "runs.list") {
        const q = (input as { query?: { active?: boolean; status?: string } } | undefined)?.query;
        if (q?.active === true) return { runs: [takeover, running], next: null, total: 2 } as never;
        if (q?.active === false) return { runs: [parked, failed], next: null, total: 2 } as never;
        return { runs: [], next: null, total: 0 } as never;
      }
      if (name === "runs.resume") {
        return { ...parked, status: "queued" } as never;
      }
      if (name === "runs.start") {
        return {
          ...makeRun({ id: "r_new", status: "queued" }),
          input: { title: "Lamp" },
          state: null,
          result: null,
          unfinishedStep: null,
          solveCheck: null,
          files: [],
          stats: null,
        } satisfies RunDetail as never;
      }
      throw new Error(`unexpected api call ${name}`);
    });

    renderRunsPage();

    // Spotlight section shows takeover card with reason, holder, and View browser link
    const spotlight = await screen.findByRole("region", { name: /Needs takeover/ });
    expect(spotlight.textContent).toContain("verify human check");
    expect(spotlight.textContent).toContain("held by web · alice");
    expect(spotlight.querySelector('a[href="/profiles/acct-a/live"]')).toBeTruthy();

    // Running run is in the active table (not duplicated with takeover)
    const activeSection = screen.getByRole("region", { name: /Running & queued/ });
    expect(activeSection.textContent).toContain("r_run");
    expect(activeSection.textContent).not.toContain("r_take");

    // Ended & parked shows parked reason and failed reason
    const endedSection = screen.getByRole("region", { name: /Ended & parked/ });
    expect(endedSection.textContent).toContain("paused for review");
    expect(endedSection.textContent).toContain("form field missing");

    // Inline Resume on parked run
    fireEvent.click(screen.getByRole("button", { name: "Resume" }));
    await waitFor(() => expect(callSpy).toHaveBeenCalledWith("runs.resume", { params: { id: "r_park" }, body: {} }));

    // Inline Run again starts a new run with the old one's input, by id
    fireEvent.click(screen.getByRole("button", { name: "Run again" }));
    await waitFor(() =>
      expect(callSpy).toHaveBeenCalledWith("runs.start", {
        body: { automation: "upload-listing", profile: "acct-a", inputFrom: "r_fail" },
      }),
    );
    expect((await screen.findByRole("status")).textContent).toContain("Started upload-listing on acct-a");
  });

  it("filters via status tabs and profile/automation selects", async () => {
    vi.spyOn(api, "call").mockImplementation(async (name) => {
      if (name === "status") {
        return {
          version: "0.4.0",
          browsers: { open: 0, max: 2 },
          display: { auto: "xvfb", available: { xvfb: true, window: false, headless: true } },
          runs: { queued: 0, running: 0, resting: 0, needsTakeover: 0, nextStartAt: null },
          machine: null,
        } as never;
      }
      if (name === "profiles.list") {
        return [{ name: "acct-a", group: "team", createdAt: NOW, settings: {}, browser: null }] as never;
      }
      if (name === "automations.list") {
        return [{ name: "upload-listing", path: "/tmp/u.ts", addedAt: NOW, loadedAt: NOW, info: null, error: null }] as never;
      }
      if (name === "runs.list") return { runs: [], next: null, total: 0 } as never;
      throw new Error(`unexpected api call ${name}`);
    });

    const { router } = renderRunsPage();

    await screen.findByRole("tab", { name: "Done" });
    fireEvent.click(screen.getByRole("tab", { name: "Done" }));
    await waitFor(() => expect(router.state.location.search).toMatchObject({ status: "done" }));

    fireEvent.change(screen.getByLabelText("Profile"), { target: { value: "acct-a" } });
    await waitFor(() => expect(router.state.location.search).toMatchObject({ status: "done", profile: "acct-a" }));

    const clearButtons = await screen.findAllByRole("button", { name: "Clear filters" });
    fireEvent.click(clearButtons[0] as HTMLElement);
    await waitFor(() => expect(router.state.location.search).toEqual({}));
  });
});
