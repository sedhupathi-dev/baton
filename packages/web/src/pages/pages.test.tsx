// @vitest-environment jsdom
import type { Event, RunDetail, TrashItem } from "@baton/shared";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { createMemoryHistory, createRootRoute, createRoute, createRouter, Outlet, RouterProvider, useParams } from "@tanstack/react-router";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { api } from "../api.ts";
import { EventsPage } from "./EventsPage.tsx";
import { GroupPage } from "./GroupsPages.tsx";
import { RunPage } from "./RunPage.tsx";
import { TrashPage } from "./TrashPage.tsx";

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

const NOW = "2026-12-01T15:00:00.000Z";

function renderRoute(initial: string) {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const root = createRootRoute({
    component: () => (
      <QueryClientProvider client={queryClient}>
        <Outlet />
      </QueryClientProvider>
    ),
  });
  const runsRoute = createRoute({ getParentRoute: () => root, path: "/runs", component: () => <div>Runs</div> });
  const runRoute = createRoute({
    getParentRoute: () => root,
    path: "/runs/$id",
    component: function Run() {
      const { id } = useParams({ strict: false }) as { id: string };
      return <RunPage id={id} />;
    },
  });
  const profilesRoute = createRoute({ getParentRoute: () => root, path: "/profiles", component: () => <div>Profiles</div> });
  const profileRoute = createRoute({ getParentRoute: () => root, path: "/profiles/$name", component: () => <div>Profile</div> });
  const liveRoute = createRoute({ getParentRoute: () => root, path: "/profiles/$name/live", component: () => <div>Live</div> });
  const groupRoute = createRoute({
    getParentRoute: () => root,
    path: "/groups/$name",
    component: function Group() {
      const { name } = useParams({ strict: false }) as { name: string };
      return <GroupPage name={name} />;
    },
  });
  const eventsRoute = createRoute({ getParentRoute: () => root, path: "/events", component: EventsPage });
  const trashRoute = createRoute({ getParentRoute: () => root, path: "/trash", component: TrashPage });

  const router = createRouter({
    routeTree: root.addChildren([runsRoute, runRoute, profilesRoute, profileRoute, liveRoute, groupRoute, eventsRoute, trashRoute]),
    history: createMemoryHistory({ initialEntries: [initial] }),
  });
  return { router, ...render(<RouterProvider router={router} />) };
}

describe("EventsPage", () => {
  it("filters events by category and search text and links subjects", async () => {
    const events: Event[] = [
      { id: 1, at: NOW, type: "browser.opened", subject: "acct-a", data: { pid: 123 } },
      { id: 2, at: NOW, type: "run.failed", subject: "r_99", data: { reason: "timeout" } },
    ];
    vi.spyOn(api, "call").mockImplementation(async (name) => {
      if (name === "events.list") return events as never;
      throw new Error(`unexpected api call ${name}`);
    });

    renderRoute("/events");

    expect(await screen.findByRole("link", { name: "r_99" })).toBeTruthy();
    expect(screen.getByRole("link", { name: "acct-a" })).toBeTruthy();

    fireEvent.click(screen.getByRole("tab", { name: "Browsers" }));
    expect(screen.queryByRole("link", { name: "r_99" })).toBeNull();
    expect(screen.getByRole("link", { name: "acct-a" })).toBeTruthy();

    fireEvent.click(screen.getByRole("tab", { name: "All" }));
    fireEvent.change(screen.getByLabelText("Filter events"), { target: { value: "timeout" } });
    expect(screen.getByRole("link", { name: "r_99" })).toBeTruthy();
    expect(screen.queryByRole("link", { name: "acct-a" })).toBeNull();
  });
});

describe("TrashPage", () => {
  it("confirms before purging an item or emptying trash", async () => {
    const items: TrashItem[] = [{ id: "tr_1", profile: "acct-old", group: "team", deletedAt: NOW, purgeAfter: "2026-12-15T15:00:00.000Z" }];
    const callSpy = vi.spyOn(api, "call").mockImplementation(async (name) => {
      if (name === "trash.list") return items as never;
      if (name === "trash.delete") return { ok: true } as never;
      if (name === "trash.empty") return { removed: 1 } as never;
      throw new Error(`unexpected api call ${name}`);
    });

    renderRoute("/trash");

    await screen.findByText("acct-old");
    fireEvent.click(screen.getByRole("button", { name: "Purge now" }));
    expect(callSpy).not.toHaveBeenCalledWith("trash.delete", expect.anything());
    fireEvent.click(screen.getByRole("button", { name: "Purge permanently" }));
    await waitFor(() => expect(callSpy).toHaveBeenCalledWith("trash.delete", { params: { id: "tr_1" } }));

    fireEvent.click(screen.getByRole("button", { name: "Empty trash" }));
    const dialog = screen.getByRole("dialog", { name: "Empty trash?" });
    fireEvent.click(dialog.querySelector("button.danger-solid") as HTMLElement);
    await waitFor(() => expect(callSpy).toHaveBeenCalledWith("trash.empty"));
  });
});

describe("GroupPage", () => {
  it("lists member profiles on GroupPage", async () => {
    vi.spyOn(api, "call").mockImplementation(async (name) => {
      if (name === "groups.get") return { name: "team", profiles: 1, settings: {} } as never;
      if (name === "profiles.list") return [{ name: "acct-a", group: "team", createdAt: NOW, settings: {}, browser: null }] as never;
      if (name === "secrets.list") return [] as never;
      if (name === "settings.get") {
        return {
          stored: {},
          effective: {
            maxBrowsers: 2,
            displayMode: "auto",
            browserExecutable: null,
            orphanCloseMin: 10,
            manualIdleMin: 30,
            retentionDays: 14,
            remoteApi: false,
            remoteApiFromInternet: false,
            mcpOverNetwork: false,
            sessionIdleDays: 30,
            sessionMaxDays: 90,
            claimIdleMin: 30,
            idleCloseMin: 15,
            windowSize: "1920,1080",
            runsPerProfile: "one-per-site",
            takeoverTimeoutMin: 30,
            defaultPriority: 0,
            agentAccess: "full",
          },
        } as never;
      }
      throw new Error(`unexpected api call ${name}`);
    });

    renderRoute("/groups/team");
    expect(await screen.findByRole("link", { name: "acct-a" })).toBeTruthy();
  });
});

describe("RunPage", () => {
  it("edits priority on a queued run and expands input JSON", async () => {
    const run: RunDetail = {
      id: "r_q1",
      automation: "upload-listing",
      profile: "acct-a",
      status: "queued",
      createdAt: NOW,
      startedAt: null,
      endedAt: null,
      step: null,
      item: null,
      reason: null,
      error: null,
      priority: 0,
      notBefore: null,
      waitingFor: "browser slot",
      pace: "normal",
      controller: null,
      controlRequest: null,
      handoverAtEnd: false,
      atEnd: false,
      input: { title: "Brass lamp" },
      state: null,
      result: null,
      unfinishedStep: null,
      solveCheck: null,
      files: [],
      stats: null,
    };
    const callSpy = vi.spyOn(api, "call").mockImplementation(async (name, arg) => {
      if (name === "runs.get") return run as never;
      if (name === "runs.log") return { lines: [] } as never;
      if (name === "automations.get")
        return { name: "upload-listing", path: "/a.ts", addedAt: NOW, loadedAt: NOW, info: null, error: null } as never;
      if (name === "runs.patch") {
        const body = (arg as { body: { priority?: number; notBefore?: string | null } }).body;
        return { ...run, priority: body.priority ?? run.priority, notBefore: body.notBefore ?? null } as never;
      }
      throw new Error(`unexpected api call ${name}`);
    });

    renderRoute("/runs/r_q1");

    fireEvent.click(await screen.findByRole("button", { name: "Edit schedule" }));
    fireEvent.change(screen.getByLabelText("Priority"), { target: { value: "5" } });
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() =>
      expect(callSpy).toHaveBeenCalledWith("runs.patch", { params: { id: "r_q1" }, body: { priority: 5, notBefore: null } }),
    );

    const previewBtn = screen.getByTitle("Expand input");
    expect(previewBtn.getAttribute("aria-expanded")).toBe("false");
    fireEvent.click(previewBtn);
    expect(previewBtn.getAttribute("aria-expanded")).toBe("true");
  });
});
