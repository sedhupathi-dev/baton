// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { createMemoryHistory, createRootRoute, createRoute, createRouter, RouterProvider } from "@tanstack/react-router";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { api } from "../api.ts";
import { Sidebar } from "./Sidebar.tsx";

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

function renderSidebar(path = "/runs") {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const root = createRootRoute({
    component: () => (
      <QueryClientProvider client={queryClient}>
        <Sidebar />
      </QueryClientProvider>
    ),
  });
  const runs = createRoute({ getParentRoute: () => root, path: "/runs" });
  const run = createRoute({ getParentRoute: () => root, path: "/runs/$id" });
  const automations = createRoute({ getParentRoute: () => root, path: "/automations" });
  const profiles = createRoute({ getParentRoute: () => root, path: "/profiles" });
  const groups = createRoute({ getParentRoute: () => root, path: "/groups" });
  const events = createRoute({ getParentRoute: () => root, path: "/events" });
  const trash = createRoute({ getParentRoute: () => root, path: "/trash" });
  const settings = createRoute({ getParentRoute: () => root, path: "/settings" });
  const router = createRouter({
    routeTree: root.addChildren([runs, run, automations, profiles, groups, events, trash, settings]),
    history: createMemoryHistory({ initialEntries: [path] }),
  });
  return render(<RouterProvider router={router} />);
}

describe("Sidebar", () => {
  it("shows takeover, running, and queue counts and marks detail routes active", async () => {
    vi.spyOn(api, "call").mockImplementation(async (name) => {
      if (name === "status") {
        return {
          version: "0.4.0",
          browsers: { open: 2, max: 4 },
          display: { auto: "xvfb", available: { xvfb: true, window: false, headless: true } },
          runs: { queued: 3, running: 1, resting: 1, needsTakeover: 2, nextStartAt: null },
          machine: null,
        } as never;
      }
      throw new Error(`unexpected api call ${name}`);
    });

    renderSidebar("/runs/r_123");

    const nav = await screen.findByRole("navigation", { name: "Main" });
    await screen.findByText(/v0\.4\.0/);
    expect(nav.textContent).toContain("2/4");
    expect(nav.textContent).toContain("3 queued");
    expect(nav.textContent).toContain("1 resting");

    const runsLink = screen.getByRole("link", { name: /Runs/ });
    expect(runsLink.getAttribute("data-status")).toBe("active");
    expect(screen.getByTitle("2 need takeover").textContent).toContain("2");
    expect(screen.getByTitle("1 running").textContent).toContain("1");
  });

  it("opens and closes the mobile navigation drawer", async () => {
    vi.spyOn(api, "call").mockResolvedValue({
      version: "0.4.0",
      browsers: { open: 1, max: 2 },
      display: { auto: "xvfb", available: { xvfb: true, window: false, headless: true } },
      runs: { queued: 0, running: 0, resting: 0, needsTakeover: 1, nextStartAt: null },
      machine: null,
    } as never);

    renderSidebar("/runs");

    const menuBtn = await screen.findByRole("button", { name: "Open navigation" });
    const nav = screen.getByRole("navigation", { name: "Main" });
    expect(menuBtn.getAttribute("aria-expanded")).toBe("false");
    expect(nav.className).not.toContain("open");

    fireEvent.click(menuBtn);
    expect(menuBtn.getAttribute("aria-expanded")).toBe("true");
    expect(nav.className).toContain("open");

    fireEvent.keyDown(window, { key: "Escape" });
    expect(nav.className).not.toContain("open");
  });
});
