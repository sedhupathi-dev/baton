// @vitest-environment jsdom
import { ApiError, type ChannelSummary } from "@baton/shared";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, configure, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { api } from "../api.ts";
import { ChannelsSection } from "./ChannelsSection.tsx";

configure({ reactStrictMode: true });

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

const channel = (more: Partial<ChannelSummary> = {}): ChannelSummary => ({
  id: "c1",
  name: "team-alerts",
  kind: "slack",
  events: ["needs_takeover", "failed"],
  groups: [],
  profiles: [],
  takeoverLink: false,
  limited: false,
  webhookHost: "hooks.slack.com",
  email: null,
  paused: null,
  failures: 0,
  lastSentAt: null,
  lastError: null,
  createdAt: "2026-12-01T15:00:00.000Z",
  ...more,
});

const mail = channel({
  id: "c2",
  name: "mail",
  kind: "email",
  webhookHost: null,
  email: {
    host: "mail.example.com",
    port: 587,
    security: "starttls",
    user: "baton",
    from: "baton@example.com",
    to: ["team@example.com"],
    hasPassword: true,
  },
});

function show(channels: ChannelSummary[], licence = "valid") {
  const call = vi.spyOn(api, "call").mockImplementation((async (name: string) => {
    if (name === "channels.list") return channels;
    if (name === "licence.get") return { state: licence, reason: null, licence: null };
    if (name === "groups.list") return [{ name: "team" }];
    if (name === "profiles.list") return [{ name: "acct-a" }];
    if (name === "channels.test") return { ok: false, error: "Slack answered 404" };
    return channels[0] ?? channel();
  }) as never);
  render(
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
      <ChannelsSection />
    </QueryClientProvider>,
  );
  return call;
}

const sentTo = (call: ReturnType<typeof show>, route: string) =>
  call.mock.calls.filter(([name]) => name === route).map(([, input]) => input);
const type = (label: RegExp | string, value: string) => fireEvent.change(screen.getByLabelText(label), { target: { value } });

describe("ChannelsSection", () => {
  it("shows where each channel sends and how it's doing", async () => {
    show([channel({ paused: { at: "x", why: "failures" }, lastError: "Slack answered 404", takeoverLink: true }), mail]);
    const first = await screen.findByRole("listitem", { name: "team-alerts" });
    expect(within(first).getByText("Paused after failures")).toBeTruthy();
    expect(within(first).getByText(/Slack answered 404/)).toBeTruthy();
    expect(within(first).getByText(/with takeover links/)).toBeTruthy();
    expect(within(first).getByRole("button", { name: "Resume" })).toBeTruthy();
    expect(screen.getByText("team@example.com")).toBeTruthy();
    expect(screen.queryByRole("status")).toBeNull();
  });

  it("says that messages need a licence", async () => {
    show([], "none");
    expect(await screen.findByText(/need a team licence/)).toBeTruthy();
  });

  it("adds a channel, with a warning about takeover links", async () => {
    const call = show([]);
    fireEvent.click((await screen.findAllByRole("button", { name: "+ Add channel" }))[0] as HTMLElement);
    type(/^Name/, "alerts");
    type(/^Webhook address/, "https://hooks.slack.com/services/T000/B000/abc");
    fireEvent.click(await screen.findByLabelText("team"));
    fireEvent.click(screen.getByLabelText(/Put a takeover link/));
    expect(screen.getByText(/Whoever reads this channel can then use the link/)).toBeTruthy();
    expect(screen.getByLabelText(/^Webhook address/).getAttribute("type")).toBe("password");
    fireEvent.click(screen.getByRole("button", { name: "Add channel" }));
    await waitFor(() => expect(sentTo(call, "channels.add")).toHaveLength(1));
    expect(sentTo(call, "channels.add")[0]).toEqual({
      body: {
        name: "alerts",
        kind: "slack",
        events: ["needs_takeover", "failed", "parked"],
        groups: ["team"],
        profiles: [],
        takeoverLink: true,
        webhook: "https://hooks.slack.com/services/T000/B000/abc",
      },
    });
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  });

  it("changes a mail channel without sending unchanged mail settings or a password", async () => {
    const call = show([mail]);
    fireEvent.click(await screen.findByRole("button", { name: "Edit" }));
    fireEvent.click(screen.getByLabelText("Done"));
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() => expect(sentTo(call, "channels.change")).toHaveLength(1));
    expect(sentTo(call, "channels.change")[0]).toEqual({
      params: { name: "mail" },
      body: { events: ["needs_takeover", "failed", "done"], takeoverLink: false },
    });
  });

  it("says when a channel's groups and profiles are gone, and keeps it that way unless others are chosen", async () => {
    const call = show([channel({ limited: true })]);
    const card = await screen.findByRole("listitem", { name: "team-alerts" });
    expect(within(card).getByText(/no run: its groups and profiles are deleted/)).toBeTruthy();
    fireEvent.click(within(card).getByRole("button", { name: "Edit" }));
    expect(screen.getByText(/it hears of no run/)).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() => expect(sentTo(call, "channels.change")).toHaveLength(1));
    expect(sentTo(call, "channels.change")[0]).not.toHaveProperty("body.groups");
    expect(sentTo(call, "channels.change")[0]).not.toHaveProperty("body.profiles");
  });

  it("says in the dialog why a change was refused", async () => {
    const call = show([channel()]);
    fireEvent.click(await screen.findByRole("button", { name: "Edit" }));
    call.mockRejectedValueOnce(new ApiError("invalid", "give a Slack incoming webhook address"));
    type(/^New webhook address/, "https://app.example.com/x");
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    expect(await within(screen.getByRole("dialog")).findByText(/give a Slack incoming webhook/)).toBeTruthy();
  });

  it("tests, pauses and removes", async () => {
    const call = show([channel()]);
    fireEvent.click(await screen.findByRole("button", { name: "Send test" }));
    expect(await screen.findByText("Not sent: Slack answered 404")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Pause" }));
    await waitFor(() => expect(sentTo(call, "channels.change")[0]).toMatchObject({ body: { paused: true } }));
    fireEvent.click(screen.getByRole("button", { name: "Remove" }));
    fireEvent.click(within(screen.getByRole("dialog")).getByRole("button", { name: "Remove" }));
    await waitFor(() => expect(sentTo(call, "channels.remove")).toEqual([{ params: { name: "team-alerts" } }]));
  });

  const edit = async (more: Partial<ChannelSummary>) => {
    const call = show([channel(more)]);
    fireEvent.click(await screen.findByRole("button", { name: "Edit" }));
    await screen.findByLabelText("team");
    const save = async () => {
      fireEvent.click(screen.getByRole("button", { name: "Save" }));
      await waitFor(() => expect(sentTo(call, "channels.change")).toHaveLength(1));
      return sentTo(call, "channels.change")[0] as { body: object };
    };
    return save;
  };
  const click = (label: string) => fireEvent.click(screen.getByLabelText(label));

  it("doesn't widen a channel whose groups are gone by ticking and unticking one", async () => {
    const save = await edit({ limited: true });
    click("team");
    expect(screen.queryByText(/it hears of no run/)).toBeNull();
    click("team");
    expect(screen.getByText(/it hears of no run/)).toBeTruthy();
    const { body } = await save();
    expect(body).not.toHaveProperty("groups");
    expect(body).not.toHaveProperty("profiles");
  });

  it("widens such a channel when that's chosen", async () => {
    const save = await edit({ limited: true });
    click("Include every run instead");
    expect(screen.getByText(/every run is included/)).toBeTruthy();
    expect((await save()).body).toMatchObject({ groups: [], profiles: [] });
  });

  it("leaves nothing hidden behind when the last shown limit is unticked", async () => {
    const save = await edit({ limited: true, profiles: ["acct-a"] });
    click("acct-a");
    expect(screen.getByText(/every run is included/)).toBeTruthy();
    expect((await save()).body).toMatchObject({ groups: [], profiles: [] });
  });

  it("says that takeover links need publicUrl", async () => {
    await edit({});
    expect(screen.getByText(/only sent when the server's publicUrl is set/)).toBeTruthy();
  });
});
