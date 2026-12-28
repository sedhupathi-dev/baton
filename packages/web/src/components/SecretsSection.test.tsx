// @vitest-environment jsdom
import { ApiError, type SecretSummary } from "@baton/shared";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, configure, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import type { ComponentProps } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { api } from "../api.ts";
import { SecretsSection } from "./SecretsSection.tsx";

configure({ reactStrictMode: true });

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

const NOW = "2026-12-01T15:00:00.000Z";
const LATER = "2026-12-01T16:00:00.000Z";

function summary(overrides: Partial<SecretSummary> & Pick<SecretSummary, "name">): SecretSummary {
  return {
    name: overrides.name,
    scope: overrides.scope ?? "global",
    scopeName: overrides.scopeName ?? null,
    inherited: overrides.inherited ?? false,
    sites: overrides.sites ?? [],
    createdAt: overrides.createdAt ?? NOW,
    updatedAt: overrides.updatedAt ?? NOW,
    lastUsedAt: overrides.lastUsedAt ?? null,
  };
}

function renderSecrets(props: ComponentProps<typeof SecretsSection>) {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return {
    queryClient,
    ...render(
      <QueryClientProvider client={queryClient}>
        <SecretsSection {...props} />
      </QueryClientProvider>,
    ),
  };
}

describe("SecretsSection list", () => {
  it("lists own and inherited secrets with their scopes, sites, http warning, unused state and long names", async () => {
    const longName = `long-name-${"x".repeat(54)}`;
    const rows: SecretSummary[] = [
      summary({
        name: "login-password",
        scope: "profile",
        scopeName: "acct-a",
        sites: ["https://app.example.com", "http://127.0.0.1:8080", "https://*.example.com"],
        updatedAt: LATER,
        lastUsedAt: null,
      }),
      summary({
        name: "team-token",
        scope: "group",
        scopeName: "team",
        inherited: true,
        sites: [],
        lastUsedAt: LATER,
      }),
      summary({
        name: "global-key",
        scope: "global",
        scopeName: null,
        inherited: true,
        sites: ["https://global.example.com"],
      }),
      summary({ name: longName, scope: "profile", scopeName: "acct-a", sites: ["https://app.example.com"] }),
    ];
    const callSpy = vi.spyOn(api, "call").mockImplementation(async (name) => {
      if (name === "secrets.list") return rows as never;
      throw new Error(`unexpected api call ${name}`);
    });

    renderSecrets({ scope: "profile", name: "acct-a" });

    expect(await screen.findByText("login-password")).toBeTruthy();
    expect(callSpy).toHaveBeenCalledWith("secrets.list", { query: { profile: "acct-a" } });
    expect(screen.getByText("Overrides apply here; inherited secrets from group or global also apply.")).toBeTruthy();
    expect(screen.getByRole("heading", { name: "Secrets" })).toBeTruthy();

    const table = screen.getByRole("table");
    expect(
      within(table)
        .getAllByRole("columnheader")
        .map((h) => h.textContent),
    ).toEqual(["Name", "Sites", "Changed", "Last used", "Actions"]);

    const row = (name: string) => screen.getByText(name).closest("tr") as HTMLElement;

    const own = row("login-password");
    expect(within(own).getByText("set here")).toBeTruthy();
    expect(within(own).queryByText(/from /)).toBeNull();
    expect(within(own).getByRole("button", { name: "Edit" })).toBeTruthy();
    expect(within(own).getByRole("button", { name: "Delete" })).toBeTruthy();
    expect(within(own).queryByRole("button", { name: "Override" })).toBeNull();
    expect(within(own).getByText("Never")).toBeTruthy();

    const httpChip = within(own).getByText("http://127.0.0.1:8080");
    expect(httpChip.className).toContain("pill");
    expect(httpChip.className).toContain("warn");
    expect(httpChip.className).toContain("mono");
    const httpsChip = within(own).getByText("https://app.example.com");
    expect(httpsChip.className).toContain("mini-tag");
    expect(httpsChip.className).toContain("mono");
    const more = within(own).getByRole("button", { name: "+1 more" });
    expect(more).toBeTruthy();
    expect(within(own).getByText("https://*.example.com")).toBeTruthy();

    const groupRow = row("team-token");
    expect(within(groupRow).getByText("from group")).toBeTruthy();
    expect(within(groupRow).queryByText("set here")).toBeNull();
    expect(within(groupRow).getByRole("button", { name: "Override" })).toBeTruthy();
    expect(within(groupRow).queryByRole("button", { name: "Edit" })).toBeNull();
    expect(within(groupRow).queryByRole("button", { name: "Delete" })).toBeNull();
    expect(within(groupRow).getByRole("button", { name: "Scripts only" })).toBeTruthy();
    expect(within(groupRow).getByText(/No sites set — scripts can use ctx\.secret/)).toBeTruthy();
    expect(within(groupRow).queryByText("Never")).toBeNull();

    const globalRow = row("global-key");
    expect(within(globalRow).getByText("from global")).toBeTruthy();
    expect(within(globalRow).queryByText("Scripts only")).toBeNull();
    expect(within(globalRow).getByText("Never")).toBeTruthy();

    const longCell = row(longName);
    const title = within(longCell).getByText(longName);
    expect(title.className).toContain("token-name");
    expect(title.getAttribute("title")).toBe(longName);
  });

  it("shows the empty state with two add buttons and the global description", async () => {
    vi.spyOn(api, "call").mockImplementation(async (name) => {
      if (name === "secrets.list") return [] as never;
      throw new Error(`unexpected api call ${name}`);
    });

    renderSecrets({ scope: "global" });

    expect(
      await screen.findByText(
        "Encrypted passwords and keys. Scripts can read them; agents can only have them filled in on the allowed sites.",
      ),
    ).toBeTruthy();
    expect(await screen.findByText("No secrets yet")).toBeTruthy();
    expect(
      screen.getByText("Store passwords and keys here instead of in scripts. Agents can have them filled in without seeing them."),
    ).toBeTruthy();
    expect(screen.getAllByRole("button", { name: "+ Add secret" })).toHaveLength(2);
  });

  it("shows a loading skeleton while secrets load", async () => {
    let calls = 0;
    let resolveList!: (value: SecretSummary[]) => void;
    vi.spyOn(api, "call").mockImplementation(async (name) => {
      if (name === "secrets.list") {
        calls++;
        if (calls === 1) {
          return new Promise<SecretSummary[]>((resolve) => {
            resolveList = resolve;
          }) as never;
        }
        return [] as never;
      }
      throw new Error(`unexpected api call ${name}`);
    });

    renderSecrets({ scope: "global" });
    expect(screen.getByRole("status", { name: "Loading secrets" })).toBeTruthy();
    resolveList([]);
    expect(await screen.findByText("No secrets yet")).toBeTruthy();
  });

  it("shows a load error with Retry and not the key box", async () => {
    let calls = 0;
    vi.spyOn(api, "call").mockImplementation(async (name) => {
      if (name === "secrets.list") {
        calls++;
        if (calls === 1) throw new Error("secrets list failed");
        return [] as never;
      }
      throw new Error(`unexpected api call ${name}`);
    });

    renderSecrets({ scope: "global" });
    expect(await screen.findByText("secrets list failed")).toBeTruthy();
    expect(screen.queryByText("Secrets unavailable")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Retry" }));
    expect(await screen.findByText("No secrets yet")).toBeTruthy();
    expect(calls).toBe(2);
  });
});

describe("SecretsSection add, edit, override and delete", () => {
  it("adds a global secret with name, value and sites, and clears the value everywhere after closing", async () => {
    const value = "correct-horse-battery-staple";
    let rows: SecretSummary[] = [];
    const setInputs: unknown[] = [];
    vi.spyOn(api, "call").mockImplementation(async (name, input) => {
      if (name === "secrets.list") return rows as never;
      if (name === "secrets.set") {
        const body = (input as { body: { name: string; value?: string; sites?: string[]; group?: string; profile?: string } }).body;
        setInputs.push(body);
        const saved = summary({ name: body.name, scope: "global", sites: body.sites ?? [] });
        rows = [saved];
        return { secret: saved, warnings: [] } as never;
      }
      throw new Error(`unexpected api call ${name}`);
    });

    const { queryClient } = renderSecrets({ scope: "global" });
    await screen.findByText("No secrets yet");
    const addButton = screen.getAllByRole("button", { name: "+ Add secret" })[0] as HTMLElement;
    fireEvent.click(addButton);
    const dialog = await screen.findByRole("dialog", { name: "Add secret" });
    fireEvent.change(within(dialog).getByLabelText("Name"), { target: { value: "login-password" } });
    const valueInput = within(dialog).getByLabelText("Value") as HTMLInputElement;
    expect(valueInput.type).toBe("password");
    expect(valueInput.getAttribute("autocomplete")).toBe("new-password");
    expect(within(dialog).getByText("Saved values are never shown again. Enter a new value to replace it later.")).toBeTruthy();
    expect(
      within(dialog).getByText("Leave blank for scripts only (ctx.secret). Without a site, Baton won't fill this secret in for an agent."),
    ).toBeTruthy();
    fireEvent.change(valueInput, { target: { value } });
    const show = within(dialog).getByRole("button", { name: "Show value" });
    expect(show.getAttribute("aria-pressed")).toBe("false");
    fireEvent.click(show);
    expect(valueInput.type).toBe("text");
    expect(within(dialog).getByRole("button", { name: "Hide value" }).getAttribute("aria-pressed")).toBe("true");
    fireEvent.click(within(dialog).getByRole("button", { name: "Hide value" }));
    expect(valueInput.type).toBe("password");
    fireEvent.change(within(dialog).getByLabelText("Allowed sites (one per line)"), {
      target: { value: "https://app.example.com\nhttps://*.example.com\n" },
    });
    fireEvent.click(within(dialog).getByRole("button", { name: "Save secret" }));

    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(setInputs).toEqual([{ name: "login-password", sites: ["https://app.example.com", "https://*.example.com"], value }]);
    expect(await screen.findByText("login-password")).toBeTruthy();
    await waitFor(() => expect(document.activeElement).toBe(addButton));

    expect(document.documentElement.outerHTML).not.toContain(value);
    expect(document.body.textContent).not.toContain(value);
    expect(document.title).not.toContain(value);
    expect(window.location.href).not.toContain(value);
    expect(
      JSON.stringify(
        queryClient
          .getQueryCache()
          .getAll()
          .map((q) => q.state.data),
      ),
    ).not.toContain(value);
  });

  it.each([
    ["group", "team", { group: "team" }],
    ["profile", "acct-a", { profile: "acct-a" }],
  ] as const)("adds a %s secret with the page scope", async (scope, name, scoped) => {
    const value = `secret-for-${scope}`;
    let rows: SecretSummary[] = [];
    const setInputs: unknown[] = [];
    vi.spyOn(api, "call").mockImplementation(async (callName, input) => {
      if (callName === "secrets.list") return rows as never;
      if (callName === "secrets.set") {
        const body = (input as { body: Record<string, unknown> }).body;
        setInputs.push(body);
        const saved = summary({
          name: String(body.name),
          scope,
          scopeName: name,
          sites: (body.sites as string[]) ?? [],
        });
        rows = [saved];
        return { secret: saved, warnings: [] } as never;
      }
      throw new Error(`unexpected api call ${callName}`);
    });

    renderSecrets({ scope, name });
    await screen.findByText("No secrets yet");
    fireEvent.click(screen.getAllByRole("button", { name: "+ Add secret" })[0] as HTMLElement);
    const dialog = await screen.findByRole("dialog", { name: "Add secret" });
    fireEvent.change(within(dialog).getByLabelText("Name"), { target: { value: "api-key" } });
    fireEvent.change(within(dialog).getByLabelText("Value"), { target: { value } });
    fireEvent.click(within(dialog).getByRole("button", { name: "Save secret" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(setInputs).toEqual([{ name: "api-key", ...scoped, sites: [], value }]);
  });

  it("edits sites without sending a value when the value field is blank", async () => {
    const rows: SecretSummary[] = [summary({ name: "shared", scope: "profile", scopeName: "acct-a", sites: ["https://app.example.com"] })];
    const setInputs: unknown[] = [];
    vi.spyOn(api, "call").mockImplementation(async (name, input) => {
      if (name === "secrets.list") return rows as never;
      if (name === "secrets.set") {
        const body = (input as { body: Record<string, unknown> }).body;
        setInputs.push(body);
        return { secret: rows[0], warnings: [] } as never;
      }
      throw new Error(`unexpected api call ${name}`);
    });

    renderSecrets({ scope: "profile", name: "acct-a" });
    await screen.findByText("shared");
    fireEvent.click(screen.getByRole("button", { name: "Edit" }));
    const dialog = await screen.findByRole("dialog", { name: "Edit shared" });
    const nameInput = within(dialog).getByLabelText("Name") as HTMLInputElement;
    expect(nameInput.value).toBe("shared");
    expect(nameInput.readOnly).toBe(true);
    const valueInput = within(dialog).getByLabelText("New value (optional)") as HTMLInputElement;
    expect(valueInput.placeholder).toBe("Leave blank to keep current value");
    expect(valueInput.value).toBe("");
    const sites = within(dialog).getByLabelText("Allowed sites (one per line)") as HTMLTextAreaElement;
    expect(sites.value).toBe("https://app.example.com");
    fireEvent.change(sites, { target: { value: "https://new.example.com\n" } });
    fireEvent.click(within(dialog).getByRole("button", { name: "Save secret" }));

    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(setInputs).toHaveLength(1);
    const sent = setInputs[0] as Record<string, unknown>;
    expect(sent).toEqual({ name: "shared", profile: "acct-a", sites: ["https://new.example.com"] });
    expect("value" in sent).toBe(false);
  });

  it("overrides an inherited row in the page scope, and deletes it in the page scope", async () => {
    let rows: SecretSummary[] = [
      summary({
        name: "team-key",
        scope: "group",
        scopeName: "team",
        inherited: true,
        sites: ["https://app.example.com"],
      }),
    ];
    const setInputs: unknown[] = [];
    const deleteInputs: unknown[] = [];
    vi.spyOn(api, "call").mockImplementation(async (name, input) => {
      if (name === "secrets.list") return rows as never;
      if (name === "secrets.set") {
        const body = (input as { body: { name: string; profile?: string; value?: string; sites?: string[] } }).body;
        setInputs.push(body);
        const own = summary({
          name: body.name,
          scope: "profile",
          scopeName: "acct-a",
          inherited: false,
          sites: body.sites ?? [],
        });
        rows = [own];
        return { secret: own, warnings: [] } as never;
      }
      if (name === "secrets.delete") {
        deleteInputs.push(input);
        rows = [];
        return { ok: true } as never;
      }
      throw new Error(`unexpected api call ${name}`);
    });

    renderSecrets({ scope: "profile", name: "acct-a" });
    await screen.findByText("team-key");
    fireEvent.click(screen.getByRole("button", { name: "Override" }));
    const dialog = await screen.findByRole("dialog", { name: "Add secret" });
    const nameInput = within(dialog).getByLabelText("Name") as HTMLInputElement;
    expect(nameInput.value).toBe("team-key");
    expect(nameInput.readOnly).toBe(true);
    fireEvent.change(within(dialog).getByLabelText("Value"), { target: { value: "override-value" } });
    fireEvent.change(within(dialog).getByLabelText("Allowed sites (one per line)"), {
      target: { value: "https://acct.example.com" },
    });
    fireEvent.click(within(dialog).getByRole("button", { name: "Save secret" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(setInputs).toEqual([{ name: "team-key", profile: "acct-a", sites: ["https://acct.example.com"], value: "override-value" }]);

    await waitFor(() => {
      const row = screen.getByText("team-key").closest("tr") as HTMLElement;
      expect(within(row).getByText("set here")).toBeTruthy();
    });
    const ownRow = screen.getByText("team-key").closest("tr") as HTMLElement;
    fireEvent.click(within(ownRow).getByRole("button", { name: "Delete" }));
    const confirm = await screen.findByRole("dialog", { name: "Delete team-key?" });
    expect(within(confirm).getByText(/^Removes the secret set here\. If an inherited secret has the same name/)).toBeTruthy();
    expect(within(confirm).getByRole("button", { name: "Keep" })).toBeTruthy();
    fireEvent.click(within(confirm).getByRole("button", { name: "Delete" }));
    await waitFor(() => expect(deleteInputs).toHaveLength(1));
    expect(deleteInputs[0]).toEqual({ params: { name: "team-key" }, query: { profile: "acct-a" } });
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  });

  it("deletes global secrets in the global scope with the standard message", async () => {
    let rows: SecretSummary[] = [summary({ name: "global-key", scope: "global", sites: ["https://app.example.com"] })];
    const deleteInputs: unknown[] = [];
    vi.spyOn(api, "call").mockImplementation(async (name, input) => {
      if (name === "secrets.list") return rows as never;
      if (name === "secrets.delete") {
        deleteInputs.push(input);
        rows = [];
        return { ok: true } as never;
      }
      throw new Error(`unexpected api call ${name}`);
    });

    renderSecrets({ scope: "global" });
    await screen.findByText("global-key");
    const row = screen.getByText("global-key").closest("tr") as HTMLElement;
    fireEvent.click(within(row).getByRole("button", { name: "Delete" }));
    const confirm = await screen.findByRole("dialog", { name: "Delete global-key?" });
    expect(within(confirm).getByText("Scripts and agents using this secret will fail until it's added again.")).toBeTruthy();
    fireEvent.click(within(confirm).getByRole("button", { name: "Delete" }));
    await waitFor(() => expect(deleteInputs).toHaveLength(1));
    expect(deleteInputs[0]).toEqual({ params: { name: "global-key" }, query: {} });
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(await screen.findByText("No secrets yet")).toBeTruthy();
  });
});

describe("SecretsSection errors and warnings", () => {
  it("keeps name and sites on an error, shows the reason, and removes the value after closing", async () => {
    const value = "never-left-behind-value";
    let rejectSet!: (error: Error) => void;
    vi.spyOn(api, "call").mockImplementation(async (name) => {
      if (name === "secrets.list") return [] as never;
      if (name === "secrets.set") {
        return new Promise((_, reject) => {
          rejectSet = reject;
        }) as never;
      }
      throw new Error(`unexpected api call ${name}`);
    });

    const { queryClient } = renderSecrets({ scope: "profile", name: "acct-a" });
    await screen.findByText("No secrets yet");
    fireEvent.click(screen.getAllByRole("button", { name: "+ Add secret" })[0] as HTMLElement);
    const dialog = await screen.findByRole("dialog", { name: "Add secret" });
    const nameInput = within(dialog).getByLabelText("Name") as HTMLInputElement;
    fireEvent.change(nameInput, { target: { value: "login-password" } });
    fireEvent.change(within(dialog).getByLabelText("Value"), { target: { value } });
    const sites = within(dialog).getByLabelText("Allowed sites (one per line)") as HTMLTextAreaElement;
    fireEvent.change(sites, { target: { value: "https://app.example.com\nhttp://127.0.0.1:8080" } });
    expect(
      within(dialog).getByText("Plain HTTP sends secrets unencrypted. Only use http:// for this machine or a private network."),
    ).toBeTruthy();
    fireEvent.click(within(dialog).getByRole("button", { name: "Save secret" }));
    expect(await within(dialog).findByRole("button", { name: "Saving…" })).toBeTruthy();
    rejectSet(new Error("site must be an origin without a path"));
    expect(await within(dialog).findByText("site must be an origin without a path")).toBeTruthy();
    expect(screen.getByRole("dialog", { name: "Add secret" })).toBeTruthy();
    expect(nameInput.value).toBe("login-password");
    expect(sites.value).toBe("https://app.example.com\nhttp://127.0.0.1:8080");
    expect(within(dialog).getByRole("alert").textContent).toBe("site must be an origin without a path");

    fireEvent.click(within(dialog).getByRole("button", { name: "Cancel" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(document.documentElement.outerHTML).not.toContain(value);
    expect(document.body.textContent).not.toContain(value);
    expect(
      JSON.stringify(
        queryClient
          .getQueryCache()
          .getAll()
          .map((q) => q.state.data),
      ),
    ).not.toContain(value);
  });

  it("shows server warnings after saving plain http sites", async () => {
    const warning = "http://127.0.0.1:8080 uses unencrypted http:// (allowed only for local and private addresses)";
    vi.spyOn(api, "call").mockImplementation(async (name) => {
      if (name === "secrets.list") return [] as never;
      if (name === "secrets.set") {
        return {
          secret: summary({ name: "local-dev", scope: "global", sites: ["http://127.0.0.1:8080"] }),
          warnings: [warning],
        } as never;
      }
      throw new Error(`unexpected api call ${name}`);
    });

    renderSecrets({ scope: "global" });
    await screen.findByText("No secrets yet");
    fireEvent.click(screen.getAllByRole("button", { name: "+ Add secret" })[0] as HTMLElement);
    const dialog = await screen.findByRole("dialog", { name: "Add secret" });
    fireEvent.change(within(dialog).getByLabelText("Name"), { target: { value: "local-dev" } });
    fireEvent.change(within(dialog).getByLabelText("Value"), { target: { value: "dev-value" } });
    fireEvent.change(within(dialog).getByLabelText("Allowed sites (one per line)"), {
      target: { value: "http://127.0.0.1:8080" },
    });
    fireEvent.click(within(dialog).getByRole("button", { name: "Save secret" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    const status = await screen.findByRole("status");
    expect(status.textContent).toContain(warning);
  });

  it("shows the Secrets unavailable box with the server reason on a key error, disables add, and retries", async () => {
    const reason = "secret key file /tmp/baton/secret.key has unsafe permissions 0644; set it to 0600";
    let calls = 0;
    vi.spyOn(api, "call").mockImplementation(async (name) => {
      if (name === "secrets.list") {
        calls++;
        return [] as never;
      }
      if (name === "secrets.set") throw new ApiError("internal", reason);
      throw new Error(`unexpected api call ${name}`);
    });

    renderSecrets({ scope: "global" });
    await screen.findByText("No secrets yet");
    fireEvent.click(screen.getAllByRole("button", { name: "+ Add secret" })[0] as HTMLElement);
    const dialog = await screen.findByRole("dialog", { name: "Add secret" });
    fireEvent.change(within(dialog).getByLabelText("Name"), { target: { value: "login-password" } });
    fireEvent.change(within(dialog).getByLabelText("Value"), { target: { value: "value" } });
    fireEvent.click(within(dialog).getByRole("button", { name: "Save secret" }));

    expect(await within(dialog).findByText(reason)).toBeTruthy();
    expect(await screen.findByText("Secrets unavailable")).toBeTruthy();
    expect(screen.getAllByText(reason).length).toBeGreaterThanOrEqual(1);
    expect(screen.getByText("Check BATON_SECRET_KEY or BATON_HOME/secret.key, then retry.")).toBeTruthy();
    for (const button of screen.getAllByRole("button", { name: "+ Add secret" })) {
      expect((button as HTMLButtonElement).disabled).toBe(true);
    }

    fireEvent.click(within(dialog).getByRole("button", { name: "Cancel" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    const before = calls;
    fireEvent.click(screen.getByRole("button", { name: "Retry" }));
    await waitFor(() => expect(screen.queryByText("Secrets unavailable")).toBeNull());
    expect(calls).toBeGreaterThan(before);
    for (const button of screen.getAllByRole("button", { name: "+ Add secret" })) {
      expect((button as HTMLButtonElement).disabled).toBe(false);
    }
  });
});
