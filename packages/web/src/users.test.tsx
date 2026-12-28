// @vitest-environment jsdom
/** Settings → Users: the table, every action with the server's refusals, the password shown once, and the licence. */
import { ApiError, type Event, type LicenceStatus, type User, type UserRole } from "@baton/shared";
import { QueryClientProvider } from "@tanstack/react-query";
import { RouterProvider } from "@tanstack/react-router";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { api, queryClient } from "./api.ts";
import { lastSignIns } from "./components/users/UsersSection.tsx";
import { router } from "./router.tsx";

const NOW = "2026-12-01T15:00:00.000Z";
const user = (name: string, role: UserRole, disabled = false): User => ({ name, role, disabled, createdAt: NOW });
const LICENCE: LicenceStatus = {
  state: "valid",
  reason: null,
  licence: {
    id: "lic-1",
    keyId: "test",
    holder: "Example Team",
    plan: "team",
    seats: 5,
    issuedAt: NOW,
    expiresAt: "2027-12-01T12:00:00.000Z",
    graceDays: 14,
    graceEndsAt: "2027-12-15T12:00:00.000Z",
  },
};

let users: User[];
let licence: LicenceStatus;
let events: Event[];
let answers: Record<string, (input: unknown) => unknown>;
const sent: [string, unknown][] = [];

beforeEach(() => {
  users = [user("sam", "admin"), user("anna", "developer"), user("olive", "operator", true)];
  licence = LICENCE;
  events = [{ id: 1, at: NOW, type: "login.ok", subject: "Anna", data: {} }];
  answers = {};
  sent.length = 0;
  queryClient.setDefaultOptions({ queries: { retry: false } });
  vi.spyOn(api, "call").mockImplementation((async (name: string, input?: unknown) => {
    if (!name.endsWith(".list") && !name.endsWith(".get") && name !== "status") sent.push([name, input]);
    const answer = answers[name];
    if (answer) return answer(input);
    if (name === "session.get") return { signedIn: true, name: "sam", role: "admin" };
    if (name === "users.list") return users;
    if (name === "licence.get") return licence;
    if (name === "events.list") return events;
    if (name === "status") throw new Error("not needed");
    if (name === "settings.get") return { stored: {}, effective: {} };
    if (name.endsWith(".list")) return [];
    return { ok: true };
  }) as never);
});

afterEach(async () => {
  if (document.body.firstChild) await act(() => router.navigate({ to: "/login" }));
  cleanup();
  queryClient.clear();
  localStorage.clear();
  vi.restoreAllMocks();
});

async function open(href = "/settings#users") {
  render(
    <QueryClientProvider client={queryClient}>
      <RouterProvider router={router} />
    </QueryClientProvider>,
  );
  const [path, hash] = href.split("#");
  await act(() => router.navigate({ to: path as "/settings", hash: hash ?? "" }));
}

const row = async (name: string) =>
  (await within(await screen.findByRole("table")).findByText(name, { selector: "b" })).closest("tr") as HTMLElement;
const menu = async (name: string) => {
  fireEvent.click(within(await row(name)).getByRole("button", { name: `Actions for ${name}` }));
  return screen.getAllByRole("menuitem").map((i) => i.textContent);
};
const choose = (item: string) => fireEvent.click(screen.getByRole("menuitem", { name: item }));
const dialog = () => screen.getByRole("dialog");
const type = (label: string, value: string) => fireEvent.change(within(dialog()).getByLabelText(label), { target: { value } });
const press = (name: string) => fireEvent.click(within(dialog()).getByRole("button", { name }));
const refuse = (name: string, message: string) => {
  answers[name] = () => {
    throw new ApiError("conflict", message);
  };
};

describe("the table", () => {
  it("shows who there is, their role, state and last sign-in", async () => {
    await open();
    const anna = await row("anna");
    await waitFor(() => expect(anna.textContent).not.toContain("Not known"));
    expect(anna.textContent).toContain("Developer");
    expect(anna.textContent).toContain("Enabled");
    expect((await row("olive")).textContent).toContain("Disabled");
    expect((await row("olive")).textContent).toContain("Not known");
    expect((await row("sam")).textContent).toContain("You");
  });

  it("offers the last admin only a new password, and says why", async () => {
    await open();
    expect((await row("sam")).textContent).toContain("The last admin: make another user an admin first.");
    expect(await menu("sam")).toEqual(["New password…"]);
  });

  it("offers everything once there's another admin", async () => {
    users = [user("sam", "admin"), user("anna", "admin"), user("olive", "operator", true)];
    await open();
    expect(await menu("sam")).toEqual(["Change role…", "New password…", "Disable…", "Delete…"]);
    fireEvent.keyDown(screen.getByRole("menu"), { key: "Escape" });
    expect(await menu("olive")).toEqual(["Change role…", "New password…", "Enable", "Delete…"]);
  });
});

describe("adding a user", () => {
  const start = async () => {
    await open();
    await row("anna");
    fireEvent.click(screen.getByRole("button", { name: "+ Add user" }));
  };

  it("sends the name, the role and a typed password, and closes", async () => {
    await start();
    expect((within(dialog()).getByRole("radio", { name: /Operator/ }) as HTMLInputElement).checked).toBe(true);
    type("Name", " otto ");
    type("Password", "a long password");
    fireEvent.click(within(dialog()).getByRole("radio", { name: /Developer/ }));
    press("Add user");
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(sent).toContainEqual(["users.create", { body: { name: "otto", role: "developer", password: "a long password" } }]);
  });

  it("shows a made password once, and keeps nothing of it", async () => {
    await start();
    type("Name", "otto");
    press("Make one");
    press("Add user");
    const code = await screen.findByText(/^[A-Za-z0-9]{20}$/);
    const made = code.textContent ?? "";
    expect(sent).toContainEqual(["users.create", { body: { name: "otto", role: "operator", password: made } }]);
    expect(dialog().textContent).toContain("It won't be shown again");
    press("Done");
    expect(document.body.textContent).not.toContain(made);
    expect(queryClient.getMutationCache().getAll()).toEqual([]);
    expect(
      JSON.stringify(
        queryClient
          .getQueryCache()
          .getAll()
          .map((q) => q.state.data),
      ),
    ).not.toContain(made);
    expect(JSON.stringify([localStorage, sessionStorage, window.location.href])).not.toContain(made);
    fireEvent.click(screen.getByRole("button", { name: "+ Add user" }));
    expect((within(dialog()).getByLabelText("Password") as HTMLInputElement).value).toBe("");
  });

  it("shows the server's refusal and stays open", async () => {
    refuse("users.create", "all 5 seats of the licence are in use: disable or delete a user first");
    await start();
    type("Name", "otto");
    type("Password", "a long password");
    press("Add user");
    expect((await within(dialog()).findByRole("alert")).textContent).toContain("all 5 seats of the licence are in use");
  });

  it("says that a licence is needed", async () => {
    licence = { state: "none", reason: null, licence: null };
    await start();
    expect(dialog().textContent).toContain("More than one user needs a team licence");
  });
});

describe("changing a user", () => {
  it("changes a role", async () => {
    await open();
    await menu("anna");
    choose("Change role…");
    fireEvent.click(within(dialog()).getByRole("radio", { name: /Operator/ }));
    press("Change role");
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(sent).toContainEqual(["users.update", { params: { name: "anna" }, body: { role: "operator" } }]);
  });

  it("sets a new password, and shows one that was made", async () => {
    await open();
    await menu("anna");
    choose("New password…");
    press("Make one");
    press("Set password");
    const made = (await screen.findByText(/^[A-Za-z0-9]{20}$/)).textContent ?? "";
    expect(sent).toContainEqual(["users.update", { params: { name: "anna" }, body: { password: made } }]);
    press("Done");
    expect(document.body.textContent).not.toContain(made);
  });

  it.each([
    [
      "Disable…",
      "Disable anna?",
      "anna's browsers and tokens stop at once.",
      "Disable",
      ["users.update", { params: { name: "anna" }, body: { disabled: true } }],
    ],
    ["Delete…", "Delete anna?", "the tokens are deleted. Runs keep the name.", "Delete", ["users.delete", { params: { name: "anna" } }]],
  ] as const)("asks before %s, says what happens, and shows a refusal", async (item, title, words, button, call) => {
    await open();
    await menu("anna");
    choose(item);
    expect(screen.getByRole("dialog", { name: title }).textContent).toContain(words);
    expect(sent).toEqual([]);
    refuse(call[0], "anna is the last admin: make another user an admin first");
    press(button);
    expect((await within(dialog()).findByRole("alert")).textContent).toContain("last admin");
    delete answers[call[0]];
    press(button);
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(sent).toContainEqual(call);
  });

  it("enables at once, and shows a refusal on the page", async () => {
    refuse("users.update", "without a team licence nobody can be enabled again");
    await open();
    await menu("olive");
    choose("Enable");
    expect((await screen.findByRole("alert")).textContent).toContain("nobody can be enabled again");
    expect(sent).toContainEqual(["users.update", { params: { name: "olive" }, body: { disabled: false } }]);
  });
});

describe("the licence", () => {
  it("shows holder, seats, end and state", async () => {
    await open();
    const section = (await screen.findByRole("heading", { name: "Licence" })).closest("section") as HTMLElement;
    await waitFor(() => expect(section.textContent).toContain("2 of 5 used"));
    expect(section.textContent).toContain("Example Team");
    expect(section.textContent).toContain("Active");
  });

  it("enters a key, shows the refusal, and keeps the key nowhere", async () => {
    licence = { state: "none", reason: null, licence: null };
    refuse("licence.set", "that isn't a licence key");
    await open();
    expect(await screen.findByText(/this server has one user/)).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Remove" })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Enter a key" }));
    type("Licence key", " secret-key-text ");
    press("Save key");
    expect((await within(dialog()).findByRole("alert")).textContent).toContain("that isn't a licence key");
    delete answers["licence.set"];
    press("Save key");
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(sent).toContainEqual(["licence.set", { body: { key: "secret-key-text" } }]);
    expect(document.body.textContent).not.toContain("secret-key-text");
    expect(queryClient.getMutationCache().getAll()).toEqual([]);
  });

  it("asks before removing", async () => {
    await open();
    fireEvent.click(await screen.findByRole("button", { name: "Remove" }));
    expect(dialog().textContent).toContain("Only admins can sign in without a licence. Nobody is deleted.");
    expect(sent).toEqual([]);
    press("Remove");
    await waitFor(() => expect(sent).toContainEqual(["licence.delete", undefined]));
  });

  it("tells admins on every page in the grace days, until closed for a day", async () => {
    licence = { ...LICENCE, state: "grace" };
    await open("/events");
    const close = await screen.findByRole("button", { name: "Close for a day" });
    expect(close.closest(".callout")?.textContent).toContain("Everything keeps working until");
    fireEvent.click(screen.getByRole("link", { name: "See the licence" }));
    expect((await screen.findByRole("tab", { name: "Users" })).getAttribute("aria-selected")).toBe("true");
    fireEvent.click(screen.getByRole("button", { name: "Close for a day" }));
    expect(screen.queryByRole("button", { name: "Close for a day" })).toBeNull();
    expect(Date.now() - Number(localStorage.getItem("baton.licenceCalloutClosed"))).toBeLessThan(60_000);
  });
});

describe("lastSignIns", () => {
  it("takes the newest sign-in, whatever the case of the name, and long names as the events cut them", () => {
    const long = "a".repeat(63);
    const at = (subject: string, at: string): Event => ({ id: 1, at, type: "login.ok", subject, data: {} });
    const last = lastSignIns([
      at("Anna", "2026-12-02T00:00:00.000Z"),
      at("anna", "2026-12-01T00:00:00.000Z"),
      at(long.slice(0, 60), NOW),
      { id: 2, at: NOW, type: "login.failed", subject: "otto", data: {} },
    ]);
    expect(last("ANNA")).toBe("2026-12-02T00:00:00.000Z");
    expect(last(long)).toBe(NOW);
    expect(last("otto")).toBeNull();
  });
});
