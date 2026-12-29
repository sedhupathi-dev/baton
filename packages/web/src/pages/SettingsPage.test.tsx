// @vitest-environment jsdom
import type { DiskUse, Settings, Status, Token } from "@baton/shared";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { createMemoryHistory, createRootRoute, createRoute, createRouter, Outlet, RouterProvider } from "@tanstack/react-router";
import { cleanup, configure, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { api } from "../api.ts";
import { SettingsPage } from "./SettingsPage.tsx";

// As in the app (main.tsx): effects run twice, so one that doesn't set itself up again shows here.
configure({ reactStrictMode: true });

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  window.location.hash = "";
});

function setProperty(target: object, key: string, value: unknown) {
  const original = Object.getOwnPropertyDescriptor(target, key);
  Object.defineProperty(target, key, { configurable: true, value });
  return () => {
    if (original) Object.defineProperty(target, key, original);
    else Reflect.deleteProperty(target, key);
  };
}

const NOW = "2026-12-01T15:00:00.000Z";

const SETTINGS: Settings = {
  stored: {},
  effective: {
    maxBrowsers: 2,
    displayMode: "auto",
    browserExecutable: null,
    orphanCloseMin: 10,
    manualIdleMin: 30,
    retentionDays: 14,
    auditDays: 365,
    remoteApi: false,
    remoteApiFromInternet: false,
    mcpOverNetwork: false,
    linkMinutes: 60,
    linksWithoutSignIn: false,
    sessionIdleDays: 30,
    sessionMaxDays: 90,
    claimIdleMin: 30,
    agentUploadDir: null,
    idleCloseMin: 15,
    windowSize: "1920,1080",
    runsPerProfile: "one-per-site",
    takeoverTimeoutMin: 30,
    defaultPriority: 0,
    redactSelectors: [],
    agentAccess: "full",
  },
};

const STATUS: Status = {
  version: "0.4.0",
  browsers: { open: 0, max: 2 },
  display: { auto: "xvfb", available: { xvfb: true, window: false, headless: true } },
  runs: { queued: 0, running: 0, resting: 0, needsTakeover: 0, nextStartAt: null },
  machine: null,
};

function renderSettings() {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const root = createRootRoute({
    component: () => (
      <QueryClientProvider client={queryClient}>
        <Outlet />
      </QueryClientProvider>
    ),
  });
  const settingsRoute = createRoute({ getParentRoute: () => root, path: "/settings", component: SettingsPage });
  const trashRoute = createRoute({ getParentRoute: () => root, path: "/trash", component: () => <div>Trash</div> });
  const loginRoute = createRoute({ getParentRoute: () => root, path: "/login", component: () => <div>Login</div> });
  const router = createRouter({
    routeTree: root.addChildren([settingsRoute, trashRoute, loginRoute]),
    history: createMemoryHistory({ initialEntries: ["/settings"] }),
  });
  return { router, ...render(<RouterProvider router={router} />) };
}

function mockBase(onDisk: () => Promise<DiskUse>) {
  return vi.spyOn(api, "call").mockImplementation(async (name) => {
    if (name === "settings.get") return SETTINGS as never;
    if (name === "status") return STATUS as never;
    if (name === "hooks.list") return [] as never;
    if (name === "tokens.list") return [] as never;
    if (name === "secrets.list") return [] as never;
    if (name === "disk") return (await onDisk()) as never;
    throw new Error(`unexpected api call ${name}`);
  });
}

describe("SettingsPage disk use", () => {
  it("measures disk use only when the Disk use tab is opened, showing a loading state first", async () => {
    let resolveDisk!: (value: DiskUse) => void;
    const diskPromise = new Promise<DiskUse>((resolve) => {
      resolveDisk = resolve;
    });
    const callSpy = mockBase(() => diskPromise);

    renderSettings();

    await screen.findByText("Max open browsers");
    expect(callSpy).not.toHaveBeenCalledWith("disk");

    fireEvent.click(screen.getByRole("tab", { name: "Disk use" }));
    expect(await screen.findByText("Measuring Baton's data folder…")).toBeTruthy();
    expect(screen.getByRole("status", { name: "Measuring disk use" })).toBeTruthy();

    resolveDisk({
      at: NOW,
      parts: {
        profiles: 2 * 1024 ** 3,
        runs: 256 * 1024 ** 2,
        uploads: 10 * 1024 ** 2,
        downloads: 5 * 1024 ** 2,
        trash: 0,
        database: 4 * 1024 ** 2,
        backups: 12 * 1024 ** 2,
        other: 1024,
      },
      total: 2 * 1024 ** 3 + 287 * 1024 ** 2 + 1024,
      free: 75 * 1024 ** 3,
    });

    expect(await screen.findByText("2.3 GB")).toBeTruthy();
    expect(screen.getByText("75 GB")).toBeTruthy();
    expect(screen.getByText(/Removed after 14 days \(28 days for failed runs\)/)).toBeTruthy();
    expect(screen.getByText(/Kept until you delete a profile/)).toBeTruthy();
    expect(screen.getByText(/The 3 newest are kept/)).toBeTruthy();
    expect(screen.getByText(/Cleared each time that profile's browser opens again/)).toBeTruthy();
    expect(screen.getAllByText(/While a run of that profile hasn't ended, its files stay/)).toHaveLength(2);
    expect(screen.getByRole("link", { name: "Open Trash" })).toBeTruthy();
    expect(window.location.hash).toBe("#disk");
  });

  it("shows an error and retries when Try again is clicked", async () => {
    let calls = 0;
    const callSpy = mockBase(async () => {
      calls++;
      if (calls === 1) throw new Error("disk scan timed out");
      return {
        at: NOW,
        parts: { profiles: 4096, runs: 0, uploads: 0, downloads: 0, trash: 0, database: 2048, backups: 0, other: 0 },
        total: 6144,
        free: 500 * 1024 ** 2,
      };
    });

    renderSettings();
    fireEvent.click(await screen.findByRole("tab", { name: "Disk use" }));

    expect(await screen.findByRole("alert")).toBeTruthy();
    expect(screen.getByText("disk scan timed out")).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: "Try again" }));
    expect(await screen.findByText("6.0 KB")).toBeTruthy();
    expect(screen.getByText("Low space")).toBeTruthy();
    expect(callSpy.mock.calls.filter(([name]) => name === "disk")).toHaveLength(2);
  });

  it("handles zero sizes cleanly across all eight parts", async () => {
    mockBase(async () => ({
      at: NOW,
      parts: { profiles: 0, runs: 0, uploads: 0, downloads: 0, trash: 0, database: 0, backups: 0, other: 0 },
      total: 0,
      free: 40 * 1024 ** 3,
    }));

    renderSettings();
    fireEvent.click(await screen.findByRole("tab", { name: "Disk use" }));

    expect(await screen.findByText("No space used yet")).toBeTruthy();
    expect(screen.getByText("40 GB")).toBeTruthy();
    for (const label of ["Browser profiles", "Runs", "Uploads", "Downloads", "Trash", "Database", "Database backups", "Other"]) {
      expect(screen.getByText(label)).toBeTruthy();
    }
    expect(screen.getAllByText("0 B").length).toBeGreaterThanOrEqual(9);
  });

  it("formats very large multi-TB and PB sizes, sorts largest first, and links back to retention settings", async () => {
    const callSpy = mockBase(async () => ({
      at: NOW,
      parts: {
        profiles: 12 * 1024 ** 4,
        runs: 1.5 * 1024 ** 4,
        uploads: 0,
        downloads: 512 * 1024 ** 3,
        trash: 100 * 1024 ** 3,
        database: 2 * 1024 ** 3,
        backups: 6 * 1024 ** 3,
        other: 1024 ** 2,
      },
      total: 14 * 1024 ** 4 + 120 * 1024 ** 3 + 1024 ** 2,
      free: 2.5 * 1024 ** 5,
    }));

    renderSettings();
    fireEvent.click(await screen.findByRole("tab", { name: "Disk use" }));

    expect(await screen.findByText("14 TB")).toBeTruthy();
    expect(screen.getByText("2.5 PB")).toBeTruthy();
    expect(screen.getByText("12 TB")).toBeTruthy();
    expect(screen.getByText("1.5 TB")).toBeTruthy();

    const rows = Array.from(document.querySelectorAll<HTMLElement>("[data-disk-part]")).map((el) => el.dataset.diskPart);
    expect(rows).toEqual(["profiles", "runs", "downloads", "trash", "backups", "database", "other", "uploads"]);

    fireEvent.click(screen.getByRole("button", { name: "Refresh" }));
    await waitFor(() => expect(callSpy.mock.calls.filter(([name]) => name === "disk")).toHaveLength(2));

    fireEvent.click(screen.getByRole("button", { name: "Change retention" }));
    expect(await screen.findByText("Data retention")).toBeTruthy();
  });
});

describe("SettingsPage display mode", () => {
  it("shows the four display modes, marks unavailable ones without disabling them, and shows the open-browser count", async () => {
    vi.spyOn(api, "call").mockImplementation(async (name) => {
      if (name === "settings.get") return SETTINGS as never;
      if (name === "status") return { ...STATUS, browsers: { open: 2, max: 4 } } as never;
      if (name === "hooks.list" || name === "tokens.list" || name === "secrets.list") return [] as never;
      throw new Error(`unexpected api call ${name}`);
    });

    renderSettings();
    const autoRadio = (await screen.findByRole("radio", { name: /^Automatic/ })) as HTMLInputElement;
    const xvfbRadio = screen.getByRole("radio", { name: /^Virtual screen/ }) as HTMLInputElement;
    const windowRadio = screen.getByRole("radio", { name: /^Normal window/ }) as HTMLInputElement;
    const headlessRadio = screen.getByRole("radio", { name: /^Headless/ }) as HTMLInputElement;

    expect(autoRadio.checked).toBe(true);
    expect(windowRadio.disabled).toBe(false);
    expect(xvfbRadio.disabled).toBe(false);
    expect(headlessRadio.disabled).toBe(false);
    expect(screen.getByText(/Currently: Virtual screen\./)).toBeTruthy();
    expect(screen.getByText("Unavailable")).toBeTruthy();
    expect(screen.getByText(/No desktop display found/)).toBeTruthy();
    expect(screen.getByText(/Some sites treat headless browsers differently\./)).toBeTruthy();
    expect(screen.getByText(/open browsers keep their current mode until reopened\./)).toBeTruthy();
  });

  it("keeps radios enabled while saving, ignores concurrent changes, preserves focus on error, and shows unavailable callout when saved", async () => {
    let currentSettings: Settings = { ...SETTINGS };
    let resolvePatch!: (value: Settings) => void;
    let rejectPatch!: (err: Error) => void;
    let patchCalls = 0;

    vi.spyOn(api, "call").mockImplementation(async (name, input) => {
      if (name === "settings.get") return currentSettings as never;
      if (name === "status") return { ...STATUS, browsers: { open: 1, max: 2 } } as never;
      if (name === "hooks.list" || name === "tokens.list" || name === "secrets.list") return [] as never;
      if (name === "settings.patch") {
        patchCalls++;
        const body = (input as { body?: { set?: { displayMode?: Settings["effective"]["displayMode"] }; unset?: string[] } }).body;
        if (body?.unset?.includes("displayMode")) {
          currentSettings = { stored: {}, effective: { ...SETTINGS.effective, displayMode: "auto" } };
          return currentSettings as never;
        }
        return new Promise((resolve, reject) => {
          resolvePatch = (next) => {
            currentSettings = next;
            resolve(next as never);
          };
          rejectPatch = reject;
        });
      }
      throw new Error(`unexpected api call ${name}`);
    });

    renderSettings();
    const windowRadio = (await screen.findByRole("radio", { name: /Normal window/ })) as HTMLInputElement;
    const headlessRadio = screen.getByRole("radio", { name: /Headless/ }) as HTMLInputElement;
    const autoRadio = screen.getByRole("radio", { name: /Automatic/ }) as HTMLInputElement;

    // 1 open browser singular wording
    expect(screen.getByText(/open browser keeps its current mode until reopened\./)).toBeTruthy();

    // Start saving window mode: radios stay enabled, aria-busy is true, concurrent change is ignored.
    windowRadio.focus();
    fireEvent.click(windowRadio);
    expect(await screen.findByText("Saving…")).toBeTruthy();
    const fieldset = document.querySelector<HTMLFieldSetElement>("fieldset.setting-choices");
    expect(fieldset?.getAttribute("aria-busy")).toBe("true");
    expect(windowRadio.disabled).toBe(false);
    expect(headlessRadio.disabled).toBe(false);
    expect(document.activeElement).toBe(windowRadio);

    fireEvent.click(headlessRadio);
    expect(patchCalls).toBe(1);

    // Fail the save: radio reverts to auto, error shown, focus stays on windowRadio.
    rejectPatch(new Error("could not save"));
    expect((await screen.findAllByRole("alert")).some((el) => el.textContent?.includes("could not save"))).toBe(true);
    await waitFor(() => expect(autoRadio.checked).toBe(true));
    expect(document.activeElement).toBe(windowRadio);

    // Try again and succeed: callout warns about unavailable mode, Reset returns to auto.
    fireEvent.click(windowRadio);
    await waitFor(() => expect(patchCalls).toBe(2));
    resolvePatch({
      stored: { displayMode: "window" },
      effective: { ...SETTINGS.effective, displayMode: "window" },
    });
    expect(await screen.findByText(/New browsers won't open in Normal window until a desktop session is available/)).toBeTruthy();
    expect(windowRadio.checked).toBe(true);

    const resetBtn = await screen.findByRole("button", { name: "Reset" });
    fireEvent.click(resetBtn);
    await waitFor(() => expect(autoRadio.checked).toBe(true));
  });
});

function baseApi(name: string): unknown {
  if (name === "settings.get") return SETTINGS;
  if (name === "status") return STATUS;
  if (name === "hooks.list") return [];
  if (name === "secrets.list") return [];
  return undefined;
}

async function openDevices() {
  renderSettings();
  fireEvent.click(await screen.findByRole("tab", { name: /Devices & tokens/ }));
}

const SAMPLE_TOKENS: Token[] = [
  { id: "t_agent", name: "agent-1", scope: "agent", createdAt: NOW, lastUsedAt: null },
  { id: "t_full", name: "full-1", scope: "full", createdAt: NOW, lastUsedAt: "2026-12-01T16:00:00.000Z" },
  { id: "t_web", name: "web · Chrome on Linux", scope: "full", createdAt: NOW, lastUsedAt: null },
  { id: "t_web_agent", name: "web · agent", scope: "agent", createdAt: NOW, lastUsedAt: null },
  { id: "t_lookalike", name: "webagent-1", scope: "full", createdAt: NOW, lastUsedAt: null },
];

describe("SettingsPage tokens", () => {
  it("lists access scopes, marks only web · devices, and shows Never when unused", async () => {
    vi.spyOn(api, "call").mockImplementation(async (name) => {
      const base = baseApi(name);
      if (base !== undefined) return base as never;
      if (name === "tokens.list") return SAMPLE_TOKENS as never;
      throw new Error(`unexpected api call ${name}`);
    });

    await openDevices();
    expect(await screen.findByText("agent-1")).toBeTruthy();
    expect(screen.getByText("Signed-in web devices and API tokens. Revoking one signs it out immediately.")).toBeTruthy();

    const table = screen.getByRole("table");
    expect(
      within(table)
        .getAllByRole("columnheader")
        .map((h) => h.textContent),
    ).toEqual(["Name", "Access", "Created", "Last used", "Actions"]);

    const row = (name: string) => screen.getByText(name).closest("tr") as HTMLElement;
    expect(within(row("agent-1")).getByText("Agent")).toBeTruthy();
    expect(within(row("agent-1")).queryByText("Full")).toBeNull();
    expect(within(row("agent-1")).queryByText("Web device")).toBeNull();
    expect(within(row("agent-1")).getByText("Never")).toBeTruthy();
    expect(within(row("full-1")).getByText("Full")).toBeTruthy();
    expect(within(row("full-1")).queryByText("Agent")).toBeNull();
    expect(within(row("full-1")).queryByText("Never")).toBeNull();
    expect(within(row("web · Chrome on Linux")).getByText("Web device")).toBeTruthy();
    expect(within(row("web · agent")).getByText("Web device")).toBeTruthy();
    expect(within(row("webagent-1")).queryByText("Web device")).toBeNull();
    expect(within(row("webagent-1")).getByText("Never")).toBeTruthy();
  });

  it("shows the empty state with its action, and a loading skeleton while tokens load", async () => {
    let resolveTokens!: (tokens: Token[]) => void;
    vi.spyOn(api, "call").mockImplementation(async (name) => {
      const base = baseApi(name);
      if (base !== undefined) return base as never;
      if (name === "tokens.list") {
        return new Promise<Token[]>((resolve) => {
          resolveTokens = resolve;
        }) as never;
      }
      throw new Error(`unexpected api call ${name}`);
    });

    await openDevices();
    expect(await screen.findByRole("status", { name: "Loading tokens" })).toBeTruthy();
    resolveTokens([]);
    expect(await screen.findByText("No active tokens")).toBeTruthy();
    expect(screen.getByText("Signed-in devices and API tokens appear here.")).toBeTruthy();
    expect(screen.getAllByRole("button", { name: "+ New token" })).toHaveLength(2);
  });

  it("retries a failed token list load", async () => {
    let calls = 0;
    vi.spyOn(api, "call").mockImplementation(async (name) => {
      const base = baseApi(name);
      if (base !== undefined) return base as never;
      if (name === "tokens.list") {
        calls++;
        if (calls === 1) throw new Error("tokens are unavailable");
        return [] as never;
      }
      throw new Error(`unexpected api call ${name}`);
    });

    await openDevices();
    expect(await screen.findByText("tokens are unavailable")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Retry" }));
    expect(await screen.findByText("No active tokens")).toBeTruthy();
    expect(calls).toBe(2);
  });

  it("opens New token with Agent preselected and sends scope agent by default", async () => {
    const callSpy = vi.spyOn(api, "call").mockImplementation(async (name, input) => {
      const base = baseApi(name);
      if (base !== undefined) return base as never;
      if (name === "tokens.list") return [] as never;
      if (name === "tokens.create") {
        expect(input).toEqual({ body: { name: "agent-1", scope: "agent" } });
        return {
          id: "t_new",
          name: "agent-1",
          scope: "agent",
          createdAt: NOW,
          lastUsedAt: null,
          token: "bt_new_token",
        } as never;
      }
      throw new Error(`unexpected api call ${name}`);
    });

    await openDevices();
    await screen.findByText("No active tokens");
    fireEvent.click(screen.getAllByRole("button", { name: "+ New token" })[0] as HTMLElement);
    const dialog = await screen.findByRole("dialog", { name: "New token" });
    const agent = within(dialog).getByRole("radio", { name: /^Agent/ }) as HTMLInputElement;
    const full = within(dialog).getByRole("radio", { name: /^Full/ }) as HTMLInputElement;
    expect(agent.checked).toBe(true);
    expect(full.checked).toBe(false);
    expect(
      within(dialog).getByText(
        "Can list runs, take over, and drive web pages, but cannot change settings, read secrets, or run shell commands.",
      ),
    ).toBeTruthy();
    expect(within(dialog).getByText("Full control of Baton, including settings, hooks, browsers, and secrets.")).toBeTruthy();

    const nameInput = within(dialog).getByLabelText("Name") as HTMLInputElement;
    expect(nameInput.placeholder).toBe("e.g. agent-1");
    expect(nameInput.getAttribute("autocomplete")).toBe("off");
    expect(nameInput.getAttribute("spellcheck")).toBe("false");
    fireEvent.change(nameInput, { target: { value: "agent-1" } });
    fireEvent.click(within(dialog).getByRole("button", { name: "Create token" }));
    expect(await screen.findByRole("dialog", { name: "Token created" })).toBeTruthy();
    expect(callSpy).toHaveBeenCalledWith("tokens.create", { body: { name: "agent-1", scope: "agent" } });
  });

  it("sends scope full when Full is chosen, shows creating state, and keeps the typed name and error on failure", async () => {
    let attempt = 0;
    let resolveCreate!: (value: unknown) => void;
    let rejectCreate!: (error: Error) => void;
    const callSpy = vi.spyOn(api, "call").mockImplementation(async (name, input) => {
      const base = baseApi(name);
      if (base !== undefined) return base as never;
      if (name === "tokens.list") return [] as never;
      if (name === "tokens.create") {
        attempt++;
        const body = (input as { body: { name: string; scope: string } }).body;
        if (attempt === 1) {
          expect(body).toEqual({ name: "my-full-token", scope: "full" });
          return new Promise((resolve, reject) => {
            resolveCreate = resolve;
            rejectCreate = reject;
          }) as never;
        }
        expect(body).toEqual({ name: "my-full-token", scope: "full" });
        return {
          id: "t_new",
          name: body.name,
          scope: body.scope,
          createdAt: NOW,
          lastUsedAt: null,
          token: "bt_full_token",
        } as never;
      }
      throw new Error(`unexpected api call ${name}`);
    });

    await openDevices();
    await screen.findByText("No active tokens");
    fireEvent.click(screen.getAllByRole("button", { name: "+ New token" })[0] as HTMLElement);
    const dialog = await screen.findByRole("dialog", { name: "New token" });
    const nameInput = within(dialog).getByLabelText("Name") as HTMLInputElement;
    fireEvent.change(nameInput, { target: { value: "my-full-token" } });
    fireEvent.click(within(dialog).getByRole("radio", { name: /^Full/ }));
    fireEvent.click(within(dialog).getByRole("button", { name: "Create token" }));

    expect(await within(dialog).findByRole("button", { name: "Creating…" })).toBeTruthy();
    rejectCreate(new Error("a token with that name already exists"));
    expect(await within(dialog).findByText("a token with that name already exists")).toBeTruthy();
    expect(screen.getByRole("dialog", { name: "New token" })).toBeTruthy();
    expect(nameInput.value).toBe("my-full-token");

    fireEvent.click(within(dialog).getByRole("button", { name: "Create token" }));
    expect(await screen.findByRole("dialog", { name: "Token created" })).toBeTruthy();
    expect(callSpy.mock.calls.filter(([name]) => name === "tokens.create")).toHaveLength(2);
    void resolveCreate;
  });

  it("shows the token once with live text and Copy token focus, copies it, and clears it on Done", async () => {
    const restoreSecure = setProperty(window, "isSecureContext", false);
    const exec = vi.fn(() => true);
    const restoreExec = setProperty(document, "execCommand", exec);
    vi.spyOn(api, "call").mockImplementation(async (name) => {
      const base = baseApi(name);
      if (base !== undefined) return base as never;
      if (name === "tokens.list") return [] as never;
      if (name === "tokens.create") {
        return {
          id: "t_new",
          name: "agent-1",
          scope: "agent",
          createdAt: NOW,
          lastUsedAt: null,
          token: "bt_secret_once_only",
        } as never;
      }
      throw new Error(`unexpected api call ${name}`);
    });

    try {
      await openDevices();
      await screen.findByText("No active tokens");
      fireEvent.click(screen.getAllByRole("button", { name: "+ New token" })[0] as HTMLElement);
      let dialog = await screen.findByRole("dialog", { name: "New token" });
      fireEvent.change(within(dialog).getByLabelText("Name"), { target: { value: "agent-1" } });
      fireEvent.click(within(dialog).getByRole("button", { name: "Create token" }));

      dialog = await screen.findByRole("dialog", { name: "Token created" });
      expect(within(dialog).getByText("Save this token now. It won't be shown again.")).toBeTruthy();
      expect(
        within(dialog).getByText("In your agent's MCP settings, add it to baton mcp as the environment variable BATON_TOKEN."),
      ).toBeTruthy();
      const code = within(dialog).getByText("bt_secret_once_only");
      expect(code.tagName).toBe("CODE");
      expect(code.className).toContain("mono");

      const status = within(dialog).getByRole("status");
      expect(status.textContent).toBe("Token created. Save it now; it won't be shown again.");
      expect(status.textContent).not.toContain("bt_secret_once_only");
      expect(dialog.getAttribute("aria-label")).toBe("Token created");
      expect(window.location.href).not.toContain("bt_secret_once_only");
      expect(document.title).not.toContain("bt_secret_once_only");
      for (const el of Array.from(dialog.querySelectorAll("*"))) {
        for (const attr of Array.from(el.attributes)) {
          expect(attr.value).not.toContain("bt_secret_once_only");
        }
        if (el.getAttribute("role") === "status") expect(el.textContent).not.toContain("bt_secret_once_only");
      }

      const copyBtn = within(dialog).getByRole("button", { name: "Copy token" });
      await waitFor(() => expect(document.activeElement).toBe(copyBtn));
      fireEvent.click(copyBtn);
      await waitFor(() => expect(copyBtn.textContent).toBe("Copied"));
      expect(exec).toHaveBeenCalled();

      fireEvent.click(within(dialog).getByRole("button", { name: "Done" }));
      await waitFor(() => expect(screen.queryByRole("dialog", { name: "Token created" })).toBeNull());
      expect(document.body.textContent).not.toContain("bt_secret_once_only");
      await waitFor(() => expect(document.activeElement).toBe(screen.getAllByRole("button", { name: "+ New token" })[0]));
      fireEvent.click(screen.getAllByRole("button", { name: "+ New token" })[0] as HTMLElement);
      const reopened = await screen.findByRole("dialog", { name: "New token" });
      expect(reopened.textContent).not.toContain("bt_secret_once_only");
    } finally {
      restoreExec();
      restoreSecure();
    }
  });

  it("shows the manual-copy fallback when the clipboard refuses", async () => {
    const restoreSecure = setProperty(window, "isSecureContext", true);
    const restoreClipboard = setProperty(navigator, "clipboard", {
      writeText: vi.fn().mockRejectedValue(new Error("clipboard denied")),
    });
    const restoreExec = setProperty(
      document,
      "execCommand",
      vi.fn(() => false),
    );
    vi.spyOn(api, "call").mockImplementation(async (name) => {
      const base = baseApi(name);
      if (base !== undefined) return base as never;
      if (name === "tokens.list") return [] as never;
      if (name === "tokens.create") {
        return {
          id: "t_new",
          name: "full-1",
          scope: "full",
          createdAt: NOW,
          lastUsedAt: null,
          token: "bt_copy_fallback",
        } as never;
      }
      throw new Error(`unexpected api call ${name}`);
    });

    try {
      await openDevices();
      await screen.findByText("No active tokens");
      fireEvent.click(screen.getAllByRole("button", { name: "+ New token" })[0] as HTMLElement);
      const dialog = await screen.findByRole("dialog", { name: "New token" });
      fireEvent.change(within(dialog).getByLabelText("Name"), { target: { value: "full-1" } });
      fireEvent.click(within(dialog).getByRole("radio", { name: /^Full/ }));
      fireEvent.click(within(dialog).getByRole("button", { name: "Create token" }));

      const created = await screen.findByRole("dialog", { name: "Token created" });
      expect(within(created).getByText("Set BATON_TOKEN to this value for the CLI or HTTP API.")).toBeTruthy();
      fireEvent.click(within(created).getByRole("button", { name: "Copy token" }));
      expect(await within(created).findByText("Couldn't copy automatically. Copy the text above manually.")).toBeTruthy();
      expect(within(created).getByRole("button", { name: "Copy token" })).toBeTruthy();
    } finally {
      restoreExec();
      restoreClipboard();
      restoreSecure();
    }
  });

  it("asks before revoking a web device and an API token with different messages", async () => {
    let current = SAMPLE_TOKENS.filter((t) => t.id === "t_web" || t.id === "t_agent");
    const callSpy = vi.spyOn(api, "call").mockImplementation(async (name, input) => {
      const base = baseApi(name);
      if (base !== undefined) return base as never;
      if (name === "tokens.list") return current as never;
      if (name === "tokens.revoke") {
        const id = (input as { params: { id: string } }).params.id;
        current = current.filter((t) => t.id !== id);
        return { ok: true } as never;
      }
      throw new Error(`unexpected api call ${name}`);
    });

    await openDevices();
    await screen.findByText("web · Chrome on Linux");

    const webRow = screen.getByText("web · Chrome on Linux").closest("tr") as HTMLElement;
    fireEvent.click(within(webRow).getByRole("button", { name: "Revoke" }));
    let dialog = await screen.findByRole("dialog", { name: "Revoke web · Chrome on Linux?" });
    expect(within(dialog).getByText("This signs that device out immediately.")).toBeTruthy();
    expect(within(dialog).getByRole("button", { name: "Keep" })).toBeTruthy();
    expect(within(dialog).getByRole("button", { name: "Revoke" })).toBeTruthy();
    expect(callSpy).not.toHaveBeenCalledWith("tokens.revoke", expect.anything());

    fireEvent.click(within(dialog).getByRole("button", { name: "Keep" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(screen.getByText("web · Chrome on Linux")).toBeTruthy();
    await waitFor(() => expect(document.activeElement).toBe(within(webRow).getByRole("button", { name: "Revoke" })));

    const apiRow = screen.getByText("agent-1").closest("tr") as HTMLElement;
    fireEvent.click(within(apiRow).getByRole("button", { name: "Revoke" }));
    dialog = await screen.findByRole("dialog", { name: "Revoke agent-1?" });
    expect(within(dialog).getByText("This token stops working immediately.")).toBeTruthy();
    fireEvent.click(within(dialog).getByRole("button", { name: "Revoke" }));
    await waitFor(() => expect(callSpy).toHaveBeenCalledWith("tokens.revoke", { params: { id: "t_agent" } }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(screen.queryByText("agent-1")).toBeNull();
    await waitFor(() => expect(document.activeElement).toBe(screen.getAllByRole("button", { name: "+ New token" })[0]));
  });

  it("shows Revoking… while a revoke is pending and shows its error in the dialog", async () => {
    let rejectRevoke!: (error: Error) => void;
    const tokens = SAMPLE_TOKENS.slice(0, 1);
    vi.spyOn(api, "call").mockImplementation(async (name) => {
      const base = baseApi(name);
      if (base !== undefined) return base as never;
      if (name === "tokens.list") return tokens as never;
      if (name === "tokens.revoke") {
        return new Promise((_, reject) => {
          rejectRevoke = reject;
        }) as never;
      }
      throw new Error(`unexpected api call ${name}`);
    });

    await openDevices();
    await screen.findByText("agent-1");
    const row = screen.getByText("agent-1").closest("tr") as HTMLElement;
    fireEvent.click(within(row).getByRole("button", { name: "Revoke" }));
    const dialog = await screen.findByRole("dialog", { name: "Revoke agent-1?" });
    fireEvent.click(within(dialog).getByRole("button", { name: "Revoke" }));
    expect(await within(dialog).findByRole("button", { name: "Revoking…" })).toBeTruthy();
    rejectRevoke(new Error("token is still in use"));
    expect(await within(dialog).findByText("token is still in use")).toBeTruthy();
    expect(screen.getByRole("dialog", { name: "Revoke agent-1?" })).toBeTruthy();
    expect(tokens).toHaveLength(1);
  });

  it("lists Agents' upload folder right below Remote API on the General tab", async () => {
    vi.spyOn(api, "call").mockImplementation(async (name) => {
      const base = baseApi(name);
      if (base !== undefined) return base as never;
      if (name === "tokens.list") return [] as never;
      throw new Error(`unexpected api call ${name}`);
    });

    renderSettings();
    await screen.findByLabelText("Remote API");
    const keys = Array.from(document.querySelectorAll<HTMLElement>("[data-setting]")).map((el) => el.dataset.setting);
    const remoteAt = keys.indexOf("remoteApi");
    expect(keys[remoteAt + 1]).toBe("agentUploadDir");
    expect(screen.getByText("Agents' upload folder")).toBeTruthy();
  });
});

describe("SettingsPage secrets tab", () => {
  it("shows the Secrets tab between General and Disk use, opens #secrets, and counts global secrets", async () => {
    vi.spyOn(api, "call").mockImplementation(async (name) => {
      if (name === "secrets.list") {
        return [
          {
            name: "global-key",
            scope: "global",
            scopeName: null,
            inherited: false,
            sites: ["https://app.example.com"],
            createdAt: NOW,
            updatedAt: NOW,
            lastUsedAt: null,
          },
        ] as never;
      }
      const base = baseApi(name);
      if (base !== undefined) return base as never;
      throw new Error(`unexpected api call ${name}`);
    });

    window.location.hash = "#secrets";
    renderSettings();
    const secretsTab = await screen.findByRole("tab", { name: /Secrets/ });
    const tabs = screen.getAllByRole("tab");
    expect(tabs.slice(0, 3).map((tab) => tab.textContent?.replace(/\d+$/, ""))).toEqual(["General", "Secrets", "Disk use"]);
    expect(secretsTab.getAttribute("aria-selected")).toBe("true");
    await waitFor(() => expect(secretsTab.querySelector(".count-pill")?.textContent).toBe("1"));
    expect(await screen.findByText("global-key")).toBeTruthy();
    expect(
      screen.getByText("Encrypted passwords and keys. Scripts can read them; agents can only have them filled in on the allowed sites."),
    ).toBeTruthy();
  });
});
