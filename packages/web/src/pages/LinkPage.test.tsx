// @vitest-environment jsdom
import type { LinkInfo, LinkSessionInfo, RunDetail } from "@baton/shared";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { allClaims, writeClaim } from "../claims.ts";
import { LiveAccessContext } from "../live/access.ts";
import { ControlBar } from "../live/ControlBar.tsx";

const server = vi.hoisted(() => {
  const state = { answer: (_path: string, _body: unknown): unknown => ({}) };
  // The page's clients keep the `fetch` there is when they are made.
  globalThis.fetch = (async (url: string, init?: RequestInit) => {
    const answer = state.answer(new URL(url).pathname, init?.body ? JSON.parse(String(init.body)) : undefined);
    if (answer instanceof Response) return answer;
    return new Response(JSON.stringify(answer), { headers: { "content-type": "application/json" } });
  }) as typeof fetch;
  return state;
});
vi.mock("../live/LiveView.tsx", () => ({ LiveView: () => <div>the live view</div> }));

const { LinkPage } = await import("./LinkPage.tsx");

const info = (more: Partial<LinkInfo> = {}): LinkInfo => ({
  automation: "upload-listing",
  profile: "acct-a",
  reason: null,
  needsSignIn: false,
  signedInAs: null,
  controlled: false,
  session: null,
  ...more,
});
const session: LinkSessionInfo = { runId: "r_1", profile: "acct-a", name: "link ab", until: "2030-01-01T00:00:00.000Z", signedIn: false };
const run = (controller: string | null): RunDetail => ({
  id: "r_1",
  automation: "upload-listing",
  profile: "acct-a",
  status: "needs_takeover",
  createdAt: session.until,
  startedAt: null,
  endedAt: null,
  step: null,
  item: null,
  reason: null,
  error: null,
  priority: 0,
  notBefore: null,
  waitingFor: null,
  pace: "normal",
  controller: controller === null ? null : { name: controller, via: "web", since: session.until, lastActiveAt: session.until },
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
});

/** The server's refusal of what somebody else holds. */
const refused = () =>
  new Response(JSON.stringify({ error: "conflict", message: "not by this claim" }), {
    status: 409,
    headers: { "content-type": "application/json" },
  });

/** Follows a link in this tab, as pasting its address would. */
async function follow(secret: string) {
  await act(async () => {
    window.history.replaceState(null, "", `/link#${secret}`);
    window.dispatchEvent(new HashChangeEvent("hashchange"));
  });
}

beforeEach(() => sessionStorage.clear());
afterEach(cleanup);

describe("the page of a takeover link", () => {
  it("shows the link in the address, not what the one before it gave this tab", async () => {
    server.answer = (path, body) => {
      if (path === "/api/link/open") return info({ profile: (body as { secret: string }).secret === "first" ? "acct-a" : "acct-b" });
      if (path === "/api/link/use") return session;
      return run(null);
    };
    render(<LinkPage />);
    await follow("first");
    fireEvent.click(await screen.findByRole("button", { name: "Take over" }));
    await screen.findByRole("button", { name: "Leave" });
    await follow("second");
    expect(await screen.findByText("acct-b")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Leave" })).toBeNull();
  });

  it("says who the browser is signed in as, and takes another account's password instead", async () => {
    server.answer = () => info({ signedInAs: "olive", controlled: true });
    render(<LinkPage />);
    await follow("signed-in");
    expect(await screen.findByText("olive")).toBeTruthy();
    expect(screen.getByText(/Someone is in control of this run right now/)).toBeTruthy();
    expect(screen.queryByLabelText("Password")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Use another account" }));
    expect(screen.getByLabelText("Password")).toBeTruthy();
  });

  it("goes on with the session this browser still has from the link", async () => {
    server.answer = (path) => (path === "/api/link/open" ? info({ session }) : run(null));
    render(<LinkPage />);
    await follow("again");
    fireEvent.click(await screen.findByRole("button", { name: "Go on" }));
    expect(await screen.findByRole("button", { name: "Leave" })).toBeTruthy();
  });

  it("asks about a link again when it is followed after another one", async () => {
    const used = new Set<string>();
    server.answer = (path, body) => {
      const { secret } = (body ?? {}) as { secret?: string };
      if (path === "/api/link/open") return used.has(secret ?? "") ? refused() : info();
      if (path === "/api/link/use") used.add(secret ?? "");
      return path === "/api/link/use" ? session : run(null);
    };
    render(<LinkPage />);
    await follow("a");
    fireEvent.click(await screen.findByRole("button", { name: "Take over" }));
    await screen.findByRole("button", { name: "Leave" });
    await follow("b");
    await screen.findByRole("button", { name: "Take over" });
    await follow("a");
    expect(await screen.findByText("This link can't be used")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Take over" })).toBeNull();
  });

  it("says as whom this browser is already in", async () => {
    server.answer = () => info({ session: { ...session, name: "olive (link ab)", signedIn: true } });
    render(<LinkPage />);
    await follow("whom");
    expect(await screen.findByText("olive (link ab)")).toBeTruthy();
  });

  it("takes control for this tab with Go on, and says when another tab has it", async () => {
    let claims = 0;
    let since = session.until;
    const held = () => ({ ...run(session.name), controller: { ...run(session.name).controller, since } });
    server.answer = (path, body) => {
      if (path === "/api/link/open") return info({ session });
      if (path === "/api/runs/r_1/claim") return { claimId: `cl_${++claims}`, run: held() };
      if (path === "/api/runs/r_1/touch") return (body as { claim: string }).claim === `cl_${claims}` ? held() : refused();
      return held();
    };
    // Held with another tab's claim: going on takes it for this one.
    claims = 1;
    render(<LinkPage />);
    await follow("tabs");
    fireEvent.click(await screen.findByRole("button", { name: "Go on" }));
    expect(await screen.findByText("the live view")).toBeTruthy();
    // And then another tab does the same.
    claims++;
    since = "2030-01-01T00:00:01.000Z";
    expect(await screen.findByText("Control moved to another tab.", undefined, { timeout: 5000 })).toBeTruthy();
    expect(screen.queryByText("the live view")).toBeNull();
    expect(screen.queryByRole("button", { name: "Resume" })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Take control here" }));
    expect(await screen.findByText("the live view", undefined, { timeout: 5000 })).toBeTruthy();
  }, 20_000);

  it("keeps the claim when the browser refuses storage", async () => {
    const refuse = () => {
      throw new Error("storage is off");
    };
    const spies = (["getItem", "setItem", "removeItem"] as const).map((m) => vi.spyOn(Storage.prototype, m).mockImplementation(refuse));
    server.answer = (path) => {
      if (path === "/api/link/use") return session;
      if (path === "/api/link/open") return info();
      return path === "/api/runs/r_1/claim" ? { claimId: "cl_kept", run: run(session.name) } : run(session.name);
    };
    render(<LinkPage />);
    await follow("no-storage");
    fireEvent.click(await screen.findByRole("button", { name: "Take over" }));
    expect(await screen.findByText("the live view")).toBeTruthy();
    expect(screen.queryByText(/another tab/)).toBeNull();
    // What the live view names to the server.
    expect(allClaims()).toContain("cl_kept");
    writeClaim("r_1", null);
    for (const spy of spies) spy.mockRestore();
  });

  it("shows the live view only while this page holds the run", async () => {
    let holder: string | null = "somebody";
    server.answer = (path) => {
      if (path === "/api/link/open") return info({ session });
      if (path === "/api/runs/r_1/claim") {
        if (holder === "somebody") return refused();
        holder = session.name;
        return { claimId: "cl_1", run: run(holder) };
      }
      if (path === "/api/runs/r_1/release") holder = null;
      return run(holder);
    };
    render(<LinkPage />);
    await follow("live");
    fireEvent.click(await screen.findByRole("button", { name: "Go on" }));
    await screen.findByText(/is in control/);
    expect(screen.queryByText("the live view")).toBeNull();
    holder = null;
    fireEvent.click(await screen.findByRole("button", { name: "Take control" }, { timeout: 5000 }));
    expect(await screen.findByText("the live view")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Release" }));
    await screen.findByRole("button", { name: "Take control" });
    expect(screen.queryByText("the live view")).toBeNull();
  }, 20_000);
});

describe("a solved run in the live view", () => {
  const bar = (keeps: boolean) =>
    render(
      <QueryClientProvider client={new QueryClient()}>
        <LiveAccessContext.Provider value={{ api: {} as never, linked: true, keeps }}>
          <ControlBar
            control={{ you: true, run: "r_1", by: { kind: "web", name: "link ab" }, resumesAt: session.until } as never}
            onTakeFreeTabs={() => {}}
            onClaimed={() => {}}
          />
        </LiveAccessContext.Provider>
      </QueryClientProvider>,
    );

  it("offers to keep control only to whoever may", () => {
    bar(false);
    expect(screen.queryByRole("button", { name: "Keep control" })).toBeNull();
    expect(screen.getByRole("button", { name: "Resume now" })).toBeTruthy();
    cleanup();
    bar(true);
    expect(screen.getByRole("button", { name: "Keep control" })).toBeTruthy();
  });
});
