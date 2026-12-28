// @vitest-environment jsdom
/** Signing in, who is signed in, and what each role gets to see of the app. */
import { ApiError, type RunDetail, type UserRole } from "@baton/shared";
import { QueryClientProvider } from "@tanstack/react-query";
import { RouterProvider } from "@tanstack/react-router";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { api, queryClient } from "./api.ts";
import { allClaims, writeClaim } from "./claims.ts";
import { handleSignedOut, router } from "./router.tsx";

const calls: string[] = [];
let signedIn: { name?: string; role: UserRole } | null;
let answers: Record<string, (input: unknown) => unknown>;

const STATUS = {
  version: "0.0.0",
  browsers: { open: 1, max: 4 },
  display: { auto: "xvfb", available: { xvfb: true, window: false, headless: true } },
  runs: { queued: 0, running: 0, resting: 0, needsTakeover: 0, nextStartAt: null },
  machine: null,
};

beforeEach(() => {
  calls.length = 0;
  signedIn = { name: "sam", role: "admin" };
  answers = {};
  queryClient.setDefaultOptions({ queries: { retry: false } });
  vi.spyOn(api, "call").mockImplementation((async (name: string, input?: unknown) => {
    calls.push(name);
    const answer = answers[name];
    if (answer) return answer(input);
    if (name === "session.get") return signedIn ? { signedIn: true, ...signedIn } : { signedIn: false };
    if (name === "session.delete") {
      signedIn = null;
      return { ok: true };
    }
    if (name === "status") return STATUS;
    if (name === "runs.list") return { runs: [], total: 0 };
    if (name.endsWith(".list")) return [];
    throw new Error(`unexpected api call ${name}`);
  }) as never);
});

afterEach(async () => {
  // The router is the app's own and remembers where it was: leave it on a page that asks the server for nothing.
  await act(() => router.navigate({ to: "/login" }));
  cleanup();
  queryClient.clear();
  sessionStorage.clear();
  vi.restoreAllMocks();
});

/** Opens the app at an address, as if it were typed. */
async function open(href: string) {
  render(
    <QueryClientProvider client={queryClient}>
      <RouterProvider router={router} />
    </QueryClientProvider>,
  );
  await act(() => router.navigate({ href }));
}

const nav = () => screen.findByRole("navigation", { name: "Main" });
const linksIn = (el: HTMLElement) =>
  ["Runs", "Automations", "Profiles", "Events", "Trash", "Settings"].filter((n) => within(el).queryByRole("link", { name: n }));

describe("what a role sees", () => {
  it.each([
    ["admin", ["Runs", "Automations", "Profiles", "Events", "Trash", "Settings"]],
    ["developer", ["Runs", "Automations", "Profiles", "Events", "Settings"]],
    ["operator", ["Runs"]],
  ] as const)("shows an %s their links", async (role, links) => {
    signedIn = { name: "sam", role };
    await open("/runs");
    expect(linksIn(await nav())).toEqual(links);
  });

  it.each([
    ["operator", "/profiles", "profiles.list"],
    ["operator", "/profiles/acct-a", "profiles.get"],
    ["operator", "/groups/team", "groups.get"],
    ["operator", "/automations", "automations.list"],
    ["operator", "/events", "events.list"],
    ["operator", "/settings", "secrets.list"],
    ["operator", "/trash", "trash.list"],
    ["developer", "/trash", "trash.list"],
    ["developer", "/settings#users", "users.list"],
    ["developer", "/settings#hooks", "hooks.list"],
  ] as const)("tells a %s who types %s that it isn't for them, and asks the server nothing", async (role, href, call) => {
    signedIn = { name: "sam", role };
    await open(href);
    expect(await screen.findByText("Only an admin can open this")).toBeTruthy();
    expect(screen.getByRole("link", { name: "Go to runs" }).getAttribute("href")).toBe("/runs");
    expect(calls).not.toContain(call);
  });
});

describe("account menu", () => {
  const openMenu = async () => {
    fireEvent.click(await screen.findByRole("button", { name: /sam/ }));
    return screen.getByRole("menu");
  };

  it("shows name and role, moves with the arrows and closes on Escape", async () => {
    signedIn = { name: "sam", role: "operator" };
    await open("/runs");
    const button = await screen.findByRole("button", { name: /sam/ });
    expect(button.textContent).toContain("operator");
    const menu = await openMenu();
    const [change, out] = within(menu).getAllByRole("menuitem");
    expect(document.activeElement).toBe(change);
    fireEvent.keyDown(menu, { key: "ArrowDown" });
    expect(document.activeElement).toBe(out);
    fireEvent.keyDown(menu, { key: "ArrowDown" });
    expect(document.activeElement).toBe(change);
    fireEvent.keyDown(menu, { key: "Escape" });
    expect(screen.queryByRole("menu")).toBeNull();
    expect(document.activeElement).toBe(button);
  });

  it("offers no password change without a user", async () => {
    signedIn = { role: "admin" };
    await open("/runs");
    fireEvent.click(await screen.findByRole("button", { name: /Signed in/ }));
    expect(screen.getAllByRole("menuitem").map((i) => i.textContent)).toEqual(["Sign out"]);
  });

  it("signs out and forgets the claims", async () => {
    writeClaim("r_1", "claim-1");
    await open("/runs");
    await openMenu();
    fireEvent.click(screen.getByRole("menuitem", { name: "Sign out" }));
    expect(await screen.findByRole("button", { name: "Sign in" })).toBeTruthy();
    expect(calls).toContain("session.delete");
    expect(allClaims()).toEqual([]);
  });

  it("changes the password, keeps nothing of it, and keeps the focus in the dialog", async () => {
    const sent = vi.fn();
    answers["me.password"] = (input) => {
      sent(input);
      if (sent.mock.calls.length === 1) throw new ApiError("forbidden", "the current password is wrong");
      return { ok: true };
    };
    await open("/runs");
    await openMenu();
    fireEvent.click(screen.getByRole("menuitem", { name: "Change password" }));
    const dialog = screen.getByRole("dialog", { name: "Change password" });
    const field = (label: string) => within(dialog).getByLabelText(label) as HTMLInputElement;
    const type = (label: string, value: string) => fireEvent.change(field(label), { target: { value } });
    expect(document.activeElement).toBe(field("Current password"));

    type("Current password", "old-password-1");
    type("New password", "new-password-1");
    type("New password again", "new-password-2");
    fireEvent.click(within(dialog).getByRole("button", { name: "Change password" }));
    expect((await within(dialog).findByRole("alert")).textContent).toContain("differ");
    expect(sent).not.toHaveBeenCalled();

    type("New password again", "new-password-1");
    fireEvent.click(within(dialog).getByRole("button", { name: "Change password" }));
    await waitFor(() => expect(within(dialog).getByRole("alert").textContent).toContain("the current password is wrong"));

    // Tab goes round within the dialog.
    const close = within(dialog).getByRole("button", { name: "Close dialog" });
    const submit = within(dialog).getByRole("button", { name: "Change password" });
    submit.focus();
    fireEvent.keyDown(window, { key: "Tab" });
    expect(document.activeElement).toBe(close);
    fireEvent.keyDown(window, { key: "Tab", shiftKey: true });
    expect(document.activeElement).toBe(submit);

    fireEvent.click(submit);
    expect((await within(dialog).findByRole("status")).textContent).toContain("Password changed");
    expect(sent).toHaveBeenLastCalledWith({ body: { old: "old-password-1", password: "new-password-1" } });
    expect(queryClient.getMutationCache().getAll()).toEqual([]);

    fireEvent.keyDown(window, { key: "Escape" });
    expect(screen.queryByRole("dialog")).toBeNull();
    await openMenu();
    fireEvent.click(screen.getByRole("menuitem", { name: "Change password" }));
    expect([...screen.getByRole("dialog").querySelectorAll("input")].map((i) => i.value)).toEqual(["", "", ""]);
  });
});

describe("sign-in", () => {
  it("asks for a name when the server needs one, keeping the password", async () => {
    signedIn = null;
    const sent: unknown[] = [];
    answers["session.create"] = (input) => {
      const { body } = input as { body: { user?: string } };
      sent.push(body);
      if (!body.user) throw new ApiError("unauthorized", "say who you are", { needsName: true });
      signedIn = { name: body.user, role: "operator" };
      return { ok: true };
    };
    await open("/runs");
    const password = (await screen.findByLabelText("Password")) as HTMLInputElement;
    expect(screen.queryByLabelText("Name")).toBeNull();
    expect(password.getAttribute("autocomplete")).toBe("current-password");
    fireEvent.change(password, { target: { value: "a-password" } });
    fireEvent.click(screen.getByRole("button", { name: "Sign in" }));

    const name = await screen.findByLabelText("Name");
    expect(name.getAttribute("autocomplete")).toBe("username");
    expect(screen.getByRole("alert").textContent).toContain("say who you are");
    await waitFor(() => expect(document.activeElement).toBe(name));
    expect(password.value).toBe("a-password");
    fireEvent.change(name, { target: { value: " sam " } });
    fireEvent.click(screen.getByRole("button", { name: "Sign in" }));
    await nav();
    expect(sent).toEqual([{ password: "a-password" }, { password: "a-password", user: "sam" }]);
  });

  it("says why someone who is kept out was sent here", async () => {
    signedIn = { name: "sam", role: "operator" };
    await open("/runs");
    await nav();
    signedIn = null;
    await act(async () => handleSignedOut(new ApiError("forbidden", "the team licence has ended", { shutOut: true })));
    expect((await screen.findByRole("alert")).textContent).toContain("the team licence has ended");
  });

  it("stays where it is for any other refusal", async () => {
    await open("/runs");
    await nav();
    await act(async () => handleSignedOut(new ApiError("forbidden", "only an admin may do that")));
    expect(screen.queryByRole("button", { name: "Sign in" })).toBeNull();
  });
});

const NOW = "2026-12-01T15:00:00.000Z";

const run = (over: Partial<RunDetail> = {}): RunDetail => ({
  id: "r_1",
  automation: "upload-listing",
  profile: "acct-a",
  status: "needs_takeover",
  createdAt: NOW,
  startedAt: NOW,
  endedAt: null,
  step: "publish",
  item: null,
  reason: "the page asks for a code",
  error: null,
  priority: 0,
  notBefore: null,
  waitingFor: null,
  pace: "normal",
  controller: null,
  controlRequest: null,
  handoverAtEnd: false,
  atEnd: false,
  input: null,
  state: null,
  result: null,
  unfinishedStep: null,
  solveCheck: null,
  files: [],
  stats: null,
  ...over,
});

/** What the run page asks for, with this run. */
function withRun(r: RunDetail) {
  answers["runs.get"] = () => r;
  answers["runs.log"] = () => ({ lines: [] });
  answers["automations.get"] = () => ({ name: r.automation, path: "/a.ts", addedAt: NOW, loadedAt: NOW, info: null, error: null });
}

const held = { via: "web" as const, name: "sam", since: NOW, lastActiveAt: NOW };

describe("an operator's runs", () => {
  beforeEach(() => {
    signedIn = { name: "sam", role: "operator" };
  });

  it("shows a waiting run without its data, its files or the whole browser", async () => {
    withRun(run({ files: [{ name: "failed-publish.png", size: 1 }] }));
    await open("/runs/r_1");
    expect(await screen.findByRole("button", { name: "Take control" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "Park" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "Stop" })).toBeTruthy();
    expect(screen.queryByRole("link", { name: "acct-a" })).toBeNull();
    expect(screen.queryByRole("link", { name: "View browser" })).toBeNull();
    expect(screen.queryByRole("img")).toBeNull();
    expect(screen.queryByText("Input")).toBeNull();
    expect(screen.queryByText("State")).toBeNull();
  });

  it("opens the browser of a run this tab holds", async () => {
    writeClaim("r_1", "claim-1");
    withRun(run({ controller: held }));
    await open("/runs/r_1");
    expect(await screen.findByRole("link", { name: "View browser" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "Resume" })).toBeTruthy();
  });

  it("offers no schedule change", async () => {
    withRun(run({ status: "queued", startedAt: null, step: null, reason: null }));
    await open("/runs/r_1");
    expect(await screen.findByText(/starts as soon as a slot is free/)).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Edit schedule" })).toBeNull();
  });

  it("can start a run, and is pointed to a developer when there's no automation", async () => {
    await open("/runs");
    fireEvent.click((await screen.findAllByRole("button", { name: "Start a run" }))[0] as HTMLElement);
    expect(await screen.findByText(/ask a developer to add one/)).toBeTruthy();
  });

  it("sees the live view of a run without the profile's page, its settings or closing the browser", async () => {
    vi.stubGlobal(
      "WebSocket",
      class {
        static OPEN = 1;
        readyState = 0;
        send() {}
        close() {}
      },
    );
    await open("/profiles/acct-a/live");
    expect(await screen.findByTestId("live-canvas")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Close browser" })).toBeNull();
    expect(screen.queryByRole("link", { name: "acct-a" })).toBeNull();
    expect(screen.queryByRole("button", { name: "New tab" })).toBeNull();
    expect(calls).not.toContain("profiles.get");
    expect(calls).not.toContain("settings.get");
    vi.unstubAllGlobals();
  });
});

describe("a developer's pages", () => {
  beforeEach(() => {
    signedIn = { name: "sam", role: "developer" };
    answers["secrets.list"] = () => [
      {
        scope: "global",
        scopeName: null,
        name: "api-token",
        sites: [],
        inherited: false,
        createdAt: NOW,
        updatedAt: NOW,
        lastUsedAt: null,
      },
    ];
    answers.disk = () => new Promise(() => {});
  });

  it("opens Settings on the secrets, without the global settings, the hooks or deleting a secret", async () => {
    await open("/settings");
    expect((await screen.findByRole("tab", { name: /^Secrets/ })).getAttribute("aria-selected")).toBe("true");
    expect(screen.queryByRole("tab", { name: "General" })).toBeNull();
    expect(screen.queryByRole("tab", { name: "Hooks" })).toBeNull();
    expect(await screen.findByRole("button", { name: "Edit" })).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Delete" })).toBeNull();
    expect(calls).not.toContain("settings.get");
    expect(calls).not.toContain("hooks.list");
  });

  it("edits a group's own settings without being shown the global ones", async () => {
    answers["groups.get"] = () => ({ name: "team", profiles: 0, settings: {} });
    await open("/groups/team");
    expect((await screen.findAllByText("Taken from the global settings, which an admin sets.")).length).toBeGreaterThan(0);
    expect(calls).not.toContain("settings.get");
  });
});
